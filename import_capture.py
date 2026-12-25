"""Import a capture.json exported by the passive Firefox extension.

The extension (see extension/README.md) only records friends/followers/
following lists the user browsed manually. This tool merges such an export
into the project's existing database format:

    user_data/Databases/<database>/users_db.json
        {"display_names": {...}, "users": {username: {relation: [username]}}}
    user_data/Databases/<database>/service.txt
    user_data/Databases/<database>/images/

Databases in this project are per-service (see service.txt), while a capture
may contain several services. Therefore:

- with --service, only that service is imported, into exactly --database;
- without --service, a capture with a single service goes into --database,
  and a multi-service capture goes into <database>-<service> per service.

Merge rules:
- "complete" lists (seen from first to last page) replace the owner's list
  for that relation, so removed connections disappear;
- "partial" lists only add connections, never remove;
- "mutual_friends" is always additive into "friends" (a complete mutual
  list is not a complete friends list).

No external dependencies.
"""

import argparse
import copy
import json
import os
import sys

from lib import shared

SUPPORTED_SCHEMA_VERSION = 1
RELATIONS = ("friends", "followers", "following", "mutual_friends")


def user_key(user):
    """Database key for a captured user: username, falling back to stable id."""
    if not isinstance(user, dict):
        return None
    username = user.get("username")
    if username:
        return str(username)
    user_id = user.get("id")
    if user_id:
        return str(user_id)
    return None


def load_capture(path):
    with open(path, "r", encoding="utf-8") as file:
        capture = json.load(file)
    if not isinstance(capture, dict):
        raise ValueError("capture file does not contain a JSON object")
    version = capture.get("schema_version")
    if version != SUPPORTED_SCHEMA_VERSION:
        raise ValueError(
            f"unsupported schema_version: {version!r} "
            f"(this importer understands version {SUPPORTED_SCHEMA_VERSION})"
        )
    if not isinstance(capture.get("lists", []), list):
        raise ValueError("capture 'lists' is not a list")
    return capture


def database_folder(user_data_dir, database):
    return os.path.join(user_data_dir, "Databases", database)


def ensure_database(user_data_dir, database, service):
    """Create folders/service.txt like scan.py; refuse service mismatches."""
    folder = database_folder(user_data_dir, database)
    os.makedirs(os.path.join(folder, shared.db_images_folder), exist_ok=True)
    service_file = os.path.join(folder, "service.txt")
    if os.path.exists(service_file):
        with open(service_file, "r", encoding="utf-8") as file:
            existing = file.read().strip()
        if existing != service:
            raise ValueError(
                f"database '{database}' belongs to service '{existing}', "
                f"not '{service}'; choose another --database name"
            )
    else:
        with open(service_file, "w", encoding="utf-8") as file:
            file.write(service)
    return folder


def load_users_db(folder):
    path = os.path.join(folder, shared.users_db_file)
    if os.path.exists(path):
        with open(path, "r", encoding="utf-8") as file:
            db = json.load(file)
        db.setdefault("display_names", {})
        db.setdefault("users", {})
        return db
    return copy.deepcopy(shared.users_db_structure)


def save_users_db(folder, users_db):
    path = os.path.join(folder, shared.users_db_file)
    with open(path, "w", encoding="utf-8") as file:
        json.dump(users_db, file, indent=2, ensure_ascii=False)


def remember_display_name(users_db, user):
    key = user_key(user)
    display_name = user.get("display_name") if isinstance(user, dict) else None
    if key and display_name:
        users_db["display_names"][key] = str(display_name)


def import_lists(users_db, lists):
    """Merge captured lists into users_db in place. Returns a report dict."""
    report = {
        "lists_imported": 0,
        "lists_skipped": 0,
        "connections_added": 0,
        "connections_removed": 0,
        "users_skipped": 0,
        "skip_reasons": [],
    }
    for captured in lists:
        relation = captured.get("relation")
        owner_key = user_key(captured.get("owner") or {})
        if relation not in RELATIONS or owner_key is None:
            report["lists_skipped"] += 1
            report["skip_reasons"].append(
                f"skipped list with relation={relation!r}, owner={captured.get('owner')!r}"
            )
            continue

        remember_display_name(users_db, captured.get("owner") or {})
        member_keys = []
        for user in captured.get("users") or []:
            key = user_key(user)
            if key is None:
                report["users_skipped"] += 1
                continue
            remember_display_name(users_db, user)
            if key != owner_key and key not in member_keys:
                member_keys.append(key)

        db_relation = "friends" if relation == "mutual_friends" else relation
        owner_entry = users_db["users"].setdefault(owner_key, {})
        existing = owner_entry.get(db_relation, [])
        replace = captured.get("status") == "complete" and relation != "mutual_friends"

        if replace:
            removed = [key for key in existing if key not in member_keys]
            added = [key for key in member_keys if key not in existing]
            owner_entry[db_relation] = member_keys
        else:
            added = [key for key in member_keys if key not in existing]
            removed = []
            owner_entry[db_relation] = existing + added

        report["lists_imported"] += 1
        report["connections_added"] += len(added)
        report["connections_removed"] += len(removed)
    return report


def plan_databases(capture, database, only_service=None):
    """Return {service: (database_name, lists)} for the import."""
    by_service = {}
    for captured in capture.get("lists", []):
        service = captured.get("service")
        if not service:
            continue
        if only_service and service != only_service:
            continue
        by_service.setdefault(service, []).append(captured)
    if only_service or len(by_service) <= 1:
        return {service: (database, lists) for service, lists in by_service.items()}
    return {
        service: (f"{database}-{service}", lists)
        for service, lists in by_service.items()
    }


def import_capture(capture_path, database, only_service=None,
                   user_data_dir=shared.user_data_folder, dry_run=False):
    capture = load_capture(capture_path)
    plan = plan_databases(capture, database, only_service)
    if not plan:
        raise ValueError("capture contains no lists for the selected service(s)")

    reports = {}
    for service in sorted(plan):
        db_name, lists = plan[service]
        folder = database_folder(user_data_dir, db_name)
        if dry_run:
            users_db = load_users_db(folder) if os.path.isdir(folder) else \
                copy.deepcopy(shared.users_db_structure)
        else:
            folder = ensure_database(user_data_dir, db_name, service)
            users_db = load_users_db(folder)
        report = import_lists(users_db, lists)
        report["database"] = db_name
        if not dry_run:
            save_users_db(folder, users_db)
        reports[service] = report
    return reports


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Import capture.json from the passive Firefox extension "
                    "into a social-friends-graph database.")
    parser.add_argument("capture", help="path to capture.json exported by the extension")
    parser.add_argument("--database", "-d", default="capture",
                        help="database name (default: capture). Multi-service captures "
                             "without --service use <database>-<service> per service.")
    parser.add_argument("--service", "-s",
                        help="import only this service (facebook, instagram, x) "
                             "into exactly --database")
    parser.add_argument("--user-data-dir", default=shared.user_data_folder,
                        help="user data folder (default: %(default)s)")
    parser.add_argument("--dry-run", action="store_true",
                        help="report what would be imported without writing")
    args = parser.parse_args(argv)

    try:
        reports = import_capture(
            args.capture, args.database, only_service=args.service,
            user_data_dir=args.user_data_dir, dry_run=args.dry_run)
    except (OSError, ValueError) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 2

    for service in sorted(reports):
        report = reports[service]
        print(
            f"{service} -> database '{report['database']}': "
            f"{report['lists_imported']} lists imported, "
            f"{report['lists_skipped']} skipped, "
            f"+{report['connections_added']} connections, "
            f"-{report['connections_removed']} removed, "
            f"{report['users_skipped']} users skipped"
        )
        for reason in report["skip_reasons"]:
            print(f"  {reason}")
    if args.dry_run:
        print("Dry run: nothing was written.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
