"""Tests for import_capture.py. Run: python3 -m unittest discover -s tests"""

import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import import_capture


def make_capture(lists):
    return {"schema_version": 1, "lists": lists}


def captured_list(service="instagram", relation="followers", status="complete",
                  owner=None, users=None):
    return {
        "service": service,
        "relation": relation,
        "status": status,
        "owner": owner or {"id": "999", "username": "owner.example",
                            "display_name": "Owner Example"},
        "users": users if users is not None else [
            {"id": "111", "username": "alice.example", "display_name": "Alice Example"},
            {"id": "222", "username": "bob.example", "display_name": "Bob Example"},
        ],
    }


class ImportCaptureTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.user_data = os.path.join(self.tmp.name, "user_data")

    def write_capture(self, capture):
        path = os.path.join(self.tmp.name, "capture.json")
        with open(path, "w", encoding="utf-8") as file:
            json.dump(capture, file)
        return path

    def read_db(self, database):
        path = os.path.join(self.user_data, "Databases", database, "users_db.json")
        with open(path, encoding="utf-8") as file:
            return json.load(file)

    def test_complete_list_import_and_service_file(self):
        path = self.write_capture(make_capture([captured_list()]))
        reports = import_capture.import_capture(
            path, "mydb", user_data_dir=self.user_data)
        self.assertEqual(reports["instagram"]["lists_imported"], 1)
        db = self.read_db("mydb")
        self.assertEqual(
            db["users"]["owner.example"]["followers"],
            ["alice.example", "bob.example"])
        self.assertEqual(db["display_names"]["alice.example"], "Alice Example")
        service_file = os.path.join(
            self.user_data, "Databases", "mydb", "service.txt")
        with open(service_file, encoding="utf-8") as file:
            self.assertEqual(file.read(), "instagram")

    def test_partial_only_adds_complete_replaces(self):
        path = self.write_capture(make_capture([captured_list()]))
        import_capture.import_capture(path, "mydb", user_data_dir=self.user_data)

        partial = captured_list(status="partial", users=[
            {"id": "333", "username": "carol.example", "display_name": "Carol"}])
        path = self.write_capture(make_capture([partial]))
        import_capture.import_capture(path, "mydb", user_data_dir=self.user_data)
        self.assertEqual(
            self.read_db("mydb")["users"]["owner.example"]["followers"],
            ["alice.example", "bob.example", "carol.example"])

        complete = captured_list(users=[
            {"id": "111", "username": "alice.example", "display_name": "Alice"}])
        path = self.write_capture(make_capture([complete]))
        reports = import_capture.import_capture(
            path, "mydb", user_data_dir=self.user_data)
        self.assertEqual(reports["instagram"]["connections_removed"], 2)
        self.assertEqual(
            self.read_db("mydb")["users"]["owner.example"]["followers"],
            ["alice.example"])

    def test_mutual_friends_never_replaces_friends(self):
        friends = captured_list(service="facebook", relation="friends")
        mutual = captured_list(
            service="facebook", relation="mutual_friends", status="complete",
            users=[{"id": "333", "username": "carol.example",
                    "display_name": "Carol"}])
        path = self.write_capture(make_capture([friends, mutual]))
        import_capture.import_capture(path, "fbdb", user_data_dir=self.user_data)
        self.assertEqual(
            self.read_db("fbdb")["users"]["owner.example"]["friends"],
            ["alice.example", "bob.example", "carol.example"])

    def test_multi_service_capture_splits_databases(self):
        capture = make_capture([
            captured_list(service="instagram"),
            captured_list(service="x", relation="following"),
        ])
        path = self.write_capture(capture)
        reports = import_capture.import_capture(
            path, "graph", user_data_dir=self.user_data)
        self.assertEqual(reports["instagram"]["database"], "graph-instagram")
        self.assertEqual(reports["x"]["database"], "graph-x")
        self.assertIn("owner.example", self.read_db("graph-x")["users"])

    def test_service_filter_uses_exact_database_name(self):
        capture = make_capture([
            captured_list(service="instagram"),
            captured_list(service="x", relation="following"),
        ])
        path = self.write_capture(capture)
        reports = import_capture.import_capture(
            path, "onlyx", only_service="x", user_data_dir=self.user_data)
        self.assertEqual(list(reports), ["x"])
        self.assertEqual(reports["x"]["database"], "onlyx")

    def test_user_without_username_falls_back_to_id(self):
        fb = captured_list(service="facebook", relation="friends", users=[
            {"id": "1002", "username": None, "display_name": "Bob Example"},
            {"id": None, "username": None, "display_name": "Nobody"},
        ])
        path = self.write_capture(make_capture([fb]))
        reports = import_capture.import_capture(
            path, "fbdb", user_data_dir=self.user_data)
        self.assertEqual(reports["facebook"]["users_skipped"], 1)
        db = self.read_db("fbdb")
        self.assertEqual(db["users"]["owner.example"]["friends"], ["1002"])
        self.assertEqual(db["display_names"]["1002"], "Bob Example")

    def test_wrong_schema_version_rejected(self):
        path = self.write_capture({"schema_version": 99, "lists": []})
        with self.assertRaises(ValueError):
            import_capture.import_capture(path, "mydb", user_data_dir=self.user_data)

    def test_service_mismatch_rejected(self):
        path = self.write_capture(make_capture([captured_list(service="instagram")]))
        import_capture.import_capture(path, "mydb", user_data_dir=self.user_data)
        path = self.write_capture(make_capture(
            [captured_list(service="facebook", relation="friends")]))
        with self.assertRaises(ValueError):
            import_capture.import_capture(path, "mydb", user_data_dir=self.user_data)

    def test_dry_run_writes_nothing(self):
        path = self.write_capture(make_capture([captured_list()]))
        import_capture.import_capture(
            path, "mydb", user_data_dir=self.user_data, dry_run=True)
        self.assertFalse(os.path.exists(
            os.path.join(self.user_data, "Databases", "mydb")))


if __name__ == "__main__":
    unittest.main()
