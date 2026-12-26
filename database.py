import os
import argparse
import shutil

from lib import shared

parser = argparse.ArgumentParser(description='Database management tool.')
parser.add_argument('database', help='database name')
parser.add_argument('--generate', '-g', action='store_true', help='generate graph from database')
parser.add_argument('--cleanup', '-c', action='store_true', help='remove markdown files from database')
parser.add_argument('--usernames', '-u', action='store_true', help='use usernames instead of display names for generating graph')
parser.add_argument('--query', '-q', help='execute query on database (keys separated with spaces)')
parser.add_argument('--merge', '-m', help='source database to merge')
parser.add_argument('--fill', '-f', action='store_true', help='display users to scan, to make database complete')
args = parser.parse_args()

def get_graph_name(user):
    if not args.usernames and user in users_db["display_names"].keys():
        return users_db["display_names"][user]
    else:
        return user

def db_cleanup(db_folder):
    files = os.listdir(db_folder)
    for file in files:
        if file.endswith('.md'):
            file_path = os.path.join(db_folder, file)
            os.remove(file_path)

db_folder = shared.databases_folder+args.database+'/'
users_db = shared.Database.load(args.database)

if args.query:
    query_split = args.query.split(" ")
    sub = users_db
    for i in query_split:
        sub = sub[i]
    print(sub)

if args.cleanup:
    db_cleanup(db_folder)
    print(f'Cleaned up database {args.database}.')

if args.generate:
    db_cleanup(db_folder)
    users_db_graph = shared.Database.format_graph(users_db)
    for user in users_db_graph["users"]:
        user_name = shared.format_file_name(get_graph_name(user))
        f_content = f'Username: **{user}**\n'
        if not args.usernames:
            f_content += f'Display name: **{user_name}**\n'
        if os.path.exists(shared.get_user_pfp_path(args.database, user)):
            # Relative to the note (notes live in the database folder, next
            # to images/), so the embed resolves whether the vault root is
            # the project folder or the database folder itself.
            f_content += f'Profile picture:\n![]({shared.db_images_folder}{shared.format_file_name(user)}.png)\n'
        f_content += '\n'
        for x in users_db_graph["users"][user]:
            if x in ["friends", "following"]:
                for friend in users_db_graph["users"][user][x]:
                    friend_name = shared.format_file_name(get_graph_name(friend))
                    f_content += f'[[{friend_name}]]\n'
        f = open(db_folder+user_name+".md", "w", encoding="utf-8")
        f.write(f_content)
        f.close()
    print("Generated graph:", args.database)

if args.merge:
    db_folder_merge = shared.databases_folder+args.merge+'/'
    if open(db_folder_merge+'service.txt', 'r').read() != open(db_folder+'service.txt', 'r').read():
        if input("Caution! You are trying to merge databases with different services. It might cause mismatch and inconsistency in database. Are you sure you want to continue? [y/n]: ") == 'y':
            shutil.copy(db_folder_merge+'service.txt', db_folder+'service.txt')
        else:
            exit()
    users_db_src = shared.Database.load(args.merge)
    users_db = shared.deep_update(users_db, users_db_src)
    shared.Database.dump(args.database, users_db)
    for file in os.listdir(db_folder_merge+shared.db_images_folder):
        if file.endswith('.png'):
            file_username = file[:-4]
            shutil.copy(shared.get_user_pfp_path(args.merge, file_username), shared.get_user_pfp_path(args.database, file_username))
    print(f'Merged database {args.merge} to {args.database}.')

if args.fill:
    users_missing_display_name = []
    users_missing_pfp = []
    for user in users_db["users"]:
        if user not in users_db["display_names"].keys():
            users_missing_display_name += [user]
        if not os.path.exists(shared.get_user_pfp_path(args.database, user)):
            users_missing_pfp += [user]
    print("Users with errors:", " ".join(users_db["users_errors"]))
    print("Users missing display name:", " ".join(users_missing_display_name))
    print("Users missing profile picture:", " ".join(users_missing_pfp))
    print("Complete list:", " ".join(users_db["users_errors"]+users_missing_display_name+users_missing_pfp))
