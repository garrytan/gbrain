"""Opens a gbrain credential backup without gbrain. Needs Python 3.9 or later and age 1.3 or later.

python3 -I open-custody-backup.py <backup> <recovery key file> <new folder> [<saved SHA-256>]

<backup> is a credentials backup or a whole `gbrain backup` archive. The script checks that it was made with your
recovery key, opens everything in memory, and only then writes the credentials. They go to <new folder>.unfinished,
which gets its real name when every file is complete.

Exit 0: everything in the backup was opened. Exit 1: nothing was written, or the output says what is missing.
"""
import base64, hashlib, hmac, json, os, re, signal, stat, struct, subprocess, sys

ARCHIVE = b"GBRAIN-BACKUP-1\n"
AGE = b"age-encryption.org/v1\n"
MAIN = "credentials/bundle.age"
KEPT = re.compile(r"credentials/pending/(cb_[0-9a-f]{16})\.age")
NAME = r"[a-z0-9][a-z0-9._-]{0,63}"
VERSION = r"cu_[0-9a-f]{16}"
MAX_LIST = 16 * 1024 * 1024
MAX_BUNDLE = 134_217_728
MAX_KEPT = 4 * MAX_BUNDLE
ORIGINS = ("local", "own_receipt", "bundle_hash", "fingerprint", "owner_checked", "unverified")
REFERENCES = ("vault_ref", "harness_grant")
FILES = ("ssh_private_key", "secret_file", "rclone_config")
SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)


def stop(why):
    sys.exit(f"Stopped: {why} Nothing was written.")


def need(true, why="its content is not what gbrain writes."):
    if not true:
        stop(why)


def shown(text):
    return "".join(c if c.isprintable() else ascii(c)[1:-1] for c in text)


def matches(pattern, text):
    return isinstance(text, str) and re.fullmatch(pattern, text) is not None


def check_tools():
    need(sys.version_info >= (3, 9), "this needs Python 3.9 or later.")
    try:
        version = subprocess.run(["age", "--version"], capture_output=True, text=True).stdout
    except OSError:
        stop("the program age is not installed, or not on your PATH.")
    number = re.match(r"v?(\d+)\.(\d+)", version)
    need(number and (int(number[1]), int(number[2])) >= (1, 3), "this needs age 1.3 or later. Older versions can't open this kind of key.")


def read_key(path):
    """The recovery key, and whether other accounts can read its file."""
    with open(path, encoding="utf-8") as file:
        text, mode = file.read(65537), os.fstat(file.fileno()).st_mode
    need(len(text) <= 65536, "the key file is too large.")
    lines = [line.strip() for line in text.splitlines()]
    keys = [line.upper() for line in lines if line and not line.startswith("#")]
    need(len(keys) == 1 and matches(r"AGE-SECRET-KEY-PQ-1[A-Z0-9]+", keys[0]), "the key file does not hold one recovery key.")
    return keys[0].encode(), bool(stat.S_IMODE(mode) & 0o077)


def auth_key_of(key):
    return hmac.new(hmac.new(bytes(32), key, hashlib.sha256).digest(), b"gbrain-custody-auth-v1\x01", hashlib.sha256).digest()


def same(mark, key, content):
    return isinstance(mark, str) and hmac.compare_digest(mark.encode(), hmac.new(key, content, hashlib.sha256).hexdigest().encode())


def read_backup(path, auth_key):
    """Reads the file once, so what is checked is what is opened. Returns its SHA-256, the bundle or None, the kept
    bundles by id or None when this is not an archive, and what is damaged outside the bundle."""
    with open(path, "rb") as file:
        digest, total = hashlib.sha256(), os.fstat(file.fileno()).st_size

        def take(size):
            data = file.read(size)
            digest.update(data)
            need(len(data) == size, "the file is cut short.")
            return data

        start = take(min(total, len(ARCHIVE)))
        if start != ARCHIVE:
            need(total <= MAX_BUNDLE, "the file is larger than any backup that gbrain writes.")
            bundle = start + take(total - len(start))
            need(not file.read(1), "the file changed while it was read.")
            return digest.hexdigest(), bundle, None, []

        size = struct.unpack(">I", take(4))[0]
        need(size <= MAX_LIST, "its list of parts is larger than any that gbrain writes.")
        raw = take(size)
        listed = json.loads(raw)
        entries = listed["entries"]
        need(all(type(e["size"]) is int and e["size"] >= 0 and isinstance(e["path"], str) for e in entries))
        paths = [e["path"] for e in entries]
        need(len(set(paths)) == len(paths), "this archive names the same part twice. Someone changed it.")
        need(len(ARCHIVE) + 4 + size + sum(e["size"] for e in entries) == total, "this archive is cut short, or longer than its own list of parts.")
        if MAIN in paths:
            mark = listed["credentials"]["mark"]
            need(matches(r"[0-9a-f]{64}", mark) and raw.count(b'"mark":"') == raw.count(mark.encode()) == raw.count(b'"mark":"%s"' % mark.encode()) == 1)
            need(same(mark, auth_key, b"gbrain-archive/1\n" + raw.replace(mark.encode(), b"0" * 64)), "this archive was not made with this recovery key, or someone changed it.")

        bundle, kept, notes, room = None, {}, [], MAX_KEPT
        for entry in entries:
            sealed = KEPT.fullmatch(entry["path"])
            need(entry["path"] != MAIN or entry["size"] <= MAX_BUNDLE)
            if sealed and entry["size"] > room:
                sealed = None
                notes.append(f"Too large to copy with the others: {shown(entry['path'])}. Restore this archive with gbrain to get it.")
            room -= entry["size"] if sealed else 0
            keep = entry["path"] == MAIN or sealed
            data, left, check = [], entry["size"], hashlib.sha256()
            while left:
                block = take(min(left, 1 << 20))
                left -= len(block)
                check.update(block)
                if keep:
                    data.append(block)
            good = check.hexdigest() == entry["sha256"]
            if entry["path"] == MAIN:
                need(good, "the credentials part of this archive is damaged.")
                bundle = b"".join(data)
            elif not good:
                notes.append(f"Damaged, and not opened: {shown(entry['path'])}.")
            elif sealed:
                kept[sealed[1]] = b"".join(data)
        need(not file.read(1), "the file changed while it was read.")
        need(any(path == MAIN or KEPT.fullmatch(path) for path in paths), "this archive holds no credentials.")
        return digest.hexdigest(), bundle, kept, notes


def open_bundle(sealed, key, auth_key):
    """The content of a bundle as JSON. The key goes to age through a pipe."""
    head = sealed.partition(b"\n--- ")
    need(sealed.startswith(AGE) and head[1] and head[0].count(b"\n-> ") == 1, "this is not a credentials backup that gbrain made. To open single files from a .gbrain folder, restore that folder with gbrain.")
    key_out, key_in = os.pipe()
    try:
        with open(key_in, "wb") as pipe:
            pipe.write(key + b"\n")
        done = subprocess.run(["age", "-d", "-i", f"/dev/fd/{key_out}"], input=sealed, capture_output=True, pass_fds=[key_out])
    finally:
        os.close(key_out)
    need(done.returncode == 0, "age could not open it. The key is wrong, or the file is damaged or cut short.")
    first, line_end, body = done.stdout.partition(b"\n")
    mark = first.decode("ascii", "replace").partition("gbrain-custody/2 bundle ")
    need(line_end and not mark[0] and mark[1], "this is not a credentials backup that gbrain made.")
    need(same(mark[2], auth_key, b"gbrain-custody/2 bundle\n" + body), "this was not made with your recovery key. Do not use it.")
    return json.loads(body)


def credentials_in(bundle):
    """Each file to write with its exact bytes, a line about each one, and what the bundle lacks."""
    need(type(bundle["version"]) is int and bundle["version"] == 1 and matches(r"cb_[0-9a-f]{16}", bundle["bundle_id"]))
    need(all(isinstance(bundle[part], list) for part in ("entries", "omitted", "excluded")) and bundle["partial"] is (len(bundle["omitted"]) > 0))
    for item in bundle["omitted"] + bundle["excluded"]:
        need(matches(NAME, item["id"]) and matches(r"[a-z_]{1,40}", item["reason"]) and (item["version_id"] is None or matches(VERSION, item["version_id"])))
    files, lines, missing, versions = {}, [], [], set()
    for entry in bundle["entries"]:
        name, version, role, status, kind, path = entry["id"], entry["version_id"], entry["role"], entry["from"]["status"], entry["type"], entry["path"]
        need(matches(NAME, name) and matches(VERSION, version) and version not in versions)
        need(role in ("live", "current", "contested", "previous") and status in ORIGINS and kind in FILES + REFERENCES and (path is None or isinstance(path, str)))
        versions.add(version)
        if kind in REFERENCES:
            need(entry["value_b64"] is None)
            lines.append(f"{name}: nothing to write. It only points to a sign-in that is kept elsewhere.")
            continue
        value = base64.b64decode(entry["value_b64"], validate=True)
        need(value and base64.b64encode(value).decode() == entry["value_b64"])
        label = "unverified" if status == "unverified" else role
        file = name if label in ("live", "current") and name not in files else f"{name}+{label}+{version}"
        need(file not in files)
        files[file] = value
        lines.append(f"{file}: {len(value)} bytes. " + (f"Its program reads {shown(path)}." if path else "No path was saved.") + (" NOT APPROVED: nobody confirmed where this copy came from." if label == "unverified" else ""))
    for item in bundle["omitted"]:
        missing.append(f"Missing from this backup: {item['id']} ({item['reason']}).")
    for item in bundle["excluded"]:
        lines.append(f"Left out of this backup on purpose: {item['id']} ({item['reason']}).")
    return files, lines, missing


def interrupted(number=None, frame=None):
    stop("it was interrupted.")


def write(folder, files):
    """Signals are held back here and looked at between two files, so no file is ever made without being known."""
    signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
    work, made = folder + ".unfinished", {}
    try:
        os.mkdir(work, 0o700)
    except FileExistsError:
        stop(f"an earlier run was cut off. {shown(work)} can hold readable secrets. Delete it, then run this again.")
    ours = os.lstat(work)
    try:
        for name, content in files.items():
            path = os.path.join(work, name)
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            try:
                with open(fd, "wb", closefd=False) as out:
                    out.write(content)
                os.fsync(fd)
            finally:
                made[path] = os.fstat(fd)
                os.close(fd)
            if signal.sigpending() & set(SIGNALS):
                interrupted()
        need(not os.path.lexists(folder), "something else made the new folder in the meantime.")
        os.rename(work, folder)
    except BaseException:
        try:
            place = os.lstat(work)
            if (place.st_ino, place.st_uid, place.st_mode) != (ours.st_ino, ours.st_uid, ours.st_mode):
                raise OSError
            for path, mine in made.items():  # A file that something else put there or changed since stays.
                now = os.lstat(path) if os.path.lexists(path) else None
                if now and (now.st_ino, now.st_mtime_ns) == (mine.st_ino, mine.st_mtime_ns):
                    os.unlink(path)
            os.rmdir(work)
        except OSError:
            sys.exit(f"Stopped: {shown(work)} holds something that this script did not write or could not delete. Look at it, then delete it.")
        raise


def main():
    if len(sys.argv) not in (4, 5):
        sys.exit("Use: python3 -I open-custody-backup.py <backup> <recovery key file> <new folder> [<saved SHA-256>]")
    sys.stdout.reconfigure(errors="backslashreplace")
    check_tools()
    for number in SIGNALS:
        signal.signal(number, interrupted)
    backup, key_file, folder = sys.argv[1], sys.argv[2], os.path.abspath(sys.argv[3] or ".")
    need(not os.path.lexists(folder), "the new folder already exists. Name one that doesn't.")
    try:
        key, key_is_shared = read_key(key_file)
        auth_key = auth_key_of(key)
        digest, sealed, kept, missing = read_backup(backup, auth_key)
        hashes = [digest] + ([hashlib.sha256(sealed).hexdigest()] if sealed is not None else [])
        need(len(sys.argv) == 4 or sys.argv[4].strip().lower() in hashes, "the backup does not have the SHA-256 that you saved.")
        files, lines, lacks = credentials_in(open_bundle(sealed, key, auth_key)) if sealed is not None else ({}, [], [])
        for name, content in (kept or {}).items():
            files[f"kept+{name}.age"] = content
            lacks.append(f"kept+{name}.age: a backup that was kept unopened inside this archive. It was copied as it is, still encrypted. Open it by itself with this script, its own recovery key and its own SHA-256.")
        lines += missing + lacks
    except OSError as error:
        stop(f"a file could not be read ({error.strerror}).")
    except Exception:
        stop("its content is damaged, or not what gbrain writes.")
    if files:
        try:
            write(folder, files)
        except OSError as error:
            stop(f"the new folder could not be filled ({error.strerror}).")
    print("\n".join(lines))
    if kept is not None:
        print("Only the credentials were checked and opened, not the memory in this archive.")
    if len(sys.argv) == 4 and sealed is None:
        print("NOTHING WAS CHECKED: no saved SHA-256 was given, and your recovery key can't check an archive that holds only kept backups. Anyone could have made this file.")
    elif len(sys.argv) == 4:
        print("No saved SHA-256 was given. The backup was made with your recovery key, but someone who once took this key's machine could have made it too.")
    if key_is_shared:
        print("Other accounts on this computer can read your recovery key file.")
    if missing or lacks or not files:
        sys.exit("Not everything is here. Look for the rest in another backup." if files else "Nothing was written, because this backup holds no credential files.")


main()
