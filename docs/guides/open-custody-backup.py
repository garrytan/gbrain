"""Opens a gbrain credential backup without gbrain. Needs Python 3.9 or later and age 1.3 or later.

python3 open-custody-backup.py <backup> <recovery key file> <new folder> [<saved SHA-256>]

<backup> is a credentials backup, one encrypted credential, or a whole `gbrain backup` archive. The script checks that
it was made with your recovery key, opens everything in memory, and only then writes the credentials to the new folder.
"""
import base64, hashlib, hmac, json, os, re, shutil, struct, subprocess, sys

MAGIC = b"GBRAIN-BACKUP-1\n"


def stop(why):
    sys.exit(f"Stopped: {why} Nothing was written.")


def shown(text):
    return "".join(c if c.isprintable() else ascii(c)[1:-1] for c in text)


def check_tools():
    if sys.version_info < (3, 9):
        stop("this needs Python 3.9 or later.")
    try:
        version = subprocess.run(["age", "--version"], capture_output=True, text=True).stdout
    except OSError:
        stop("the program age is not installed, or not on your PATH.")
    number = re.match(r"v?(\d+)\.(\d+)", version)
    if not number or (int(number[1]), int(number[2])) < (1, 3):
        stop("this needs age 1.3 or later. Older versions can't open this kind of key.")


def read_key(path):
    lines = [line.strip() for line in open(path, encoding="utf-8").read().splitlines()]
    keys = [line.upper() for line in lines if line and not line.startswith("#")]
    if len(keys) != 1 or not re.fullmatch(r"AGE-SECRET-KEY-PQ-1[A-Z0-9]+", keys[0]):
        stop("the key file does not hold one recovery key.")
    return keys[0].encode()


def auth_key_of(key):
    return hmac.new(hmac.new(bytes(32), key, hashlib.sha256).digest(), b"gbrain-custody-auth-v1\x01", hashlib.sha256).digest()


def parts_of(path):
    """The encrypted parts of a file, the main one first, with the SHA-256 of the whole file."""
    with open(path, "rb") as file:
        digest = hashlib.sha256()
        for block in iter(lambda: file.read(1 << 20), b""):
            digest.update(block)
        file.seek(0)
        if file.read(len(MAGIC)) != MAGIC:
            file.seek(0)
            return digest.hexdigest(), [("main", file.read())]
        manifest = json.loads(file.read(struct.unpack(">I", file.read(4))[0]))
        parts = []
        for entry in manifest["entries"]:
            kept = re.fullmatch(r"credentials/pending/(cb_[0-9a-f]{16})\.age", entry["path"])
            if kept or entry["path"] == "credentials/bundle.age":
                parts.append((kept[1] if kept else "main", file.read(entry["size"])))
                if hashlib.sha256(parts[-1][1]).hexdigest() != entry["sha256"]:
                    stop("the credentials part of this archive is damaged.")
            else:
                file.seek(entry["size"], os.SEEK_CUR)
        if not parts:
            stop("this archive holds no credentials.")
        return digest.hexdigest(), sorted(parts, key=lambda part: part[0] != "main")


def opened(sealed, key):
    """The kind and content of one encrypted part, or None when age can't open it. The key goes to age through a pipe."""
    key_out, key_in = os.pipe()
    try:
        os.write(key_in, key + b"\n")
        os.close(key_in)
        done = subprocess.run(["age", "-d", "-i", f"/dev/fd/{key_out}"], input=sealed, capture_output=True, pass_fds=[key_out])
    finally:
        os.close(key_out)
    if done.returncode != 0:
        return None
    head, _, body = done.stdout.partition(b"\n")
    words = head.split(b" ")
    if len(words) != 3 or words[0] != b"gbrain-custody/2":
        stop("this is not a file that gbrain made.")
    mark = hmac.new(auth_key_of(key), words[0] + b" " + words[1] + b"\n" + body, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(words[2], mark.encode()):
        stop("this was not made with your recovery key. Do not use it.")
    return words[1], body


def value_in(text):
    encoded = re.search(r"^value_base64: (\S+)$", text, re.M)
    if encoded:
        return base64.b64decode(encoded[1], validate=True)
    block = re.search(r"^value: \|2?([-+]?)\n((?:  [^\n]*\n|\n)*)", text, re.M)
    if not block:
        return None
    lines = re.sub(r"^  ", "", block[2], flags=re.M)
    return (lines if block[1] == "+" else lines.rstrip("\n") + ("" if block[1] else "\n")).encode()


def credential(body, name, version):
    """The exact bytes of one credential and where it belongs, checked against the names that the backup gave it."""
    text = body.decode()
    meta = re.search(r"^gbrain:\n((?:  .*\n?)*)", text, re.M)[1]
    inside = re.search(r"^id: [\"']?([^\s\"']+)", text, re.M)[1]
    its_version = re.search(r"^  version_id: [\"']?(cu_[0-9a-f]{16})[\"']?$", meta, re.M)[1]
    if not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", inside) or name not in (None, inside) or version not in (None, its_version):
        stop("a name in it is not one that gbrain writes.")
    value = value_in(text)
    if len(value or b"") != int(re.search(r"^  size: (\d+)$", meta, re.M)[1]):
        stop("a credential in it does not have its recorded size.")
    path = re.search(r"^  path: (.+)$", text, re.M)
    if value is None:
        return inside, its_version, body, "nothing to place: this only points to a sign-in kept elsewhere"
    return inside, its_version, value, f"belongs at {shown(path[1])}" if path else "no path saved"


def collect(parts, key):
    files, notes = {}, []
    for part, sealed in parts:
        found = opened(sealed, key)
        if found is None:
            if part == "main":
                stop("age could not open it. The key is wrong, or the file is damaged or cut short.")
            notes.append(f"Not opened: the kept backup {part} inside this archive. It needs another recovery key, or it is damaged.")
            continue
        kind, body = found
        if kind == b"bundle":
            bundle = json.loads(body)
            entries = [(e["id"], e["version_id"], e["role"], opened(base64.b64decode(e["sealed_b64"], validate=True), key)) for e in bundle["entries"]]
            if len({entry[1] for entry in entries}) != len(entries):
                stop("one credential is in it twice.")
            for item in bundle["omitted"]:
                notes.append(f"Missing from this backup: {shown(str(item['id']))} ({shown(str(item['reason']))}).")
            for item in bundle["excluded"]:
                notes.append(f"Left out on purpose: {shown(str(item['id']))} ({shown(str(item['reason']))}).")
        else:
            entries = [(None, None, "current", found)]
        for name, version, role, inner in entries:
            if inner is None or inner[0] != b"credential" or role not in ("live", "current", "contested", "previous"):
                stop("a credential in it is damaged.")
            name, version, value, place = credential(inner[1], name, version)
            newest = part == "main" and role in ("live", "current") and name not in files
            file = name if newest else f"{name}.{role if part == 'main' else 'kept'}.{version}"
            if file in files:
                stop("two credentials in it have the same name.")
            files[file] = (value, place)
    if not files:
        stop("nothing in it could be opened with this key.")
    return files, notes


def write(folder, files):
    os.mkdir(folder, 0o700)
    try:
        for name, (value, _) in files.items():
            with open(os.open(os.path.join(folder, name), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as out:
                out.write(value)
    except BaseException:
        shutil.rmtree(folder)
        raise


def main():
    if len(sys.argv) not in (4, 5):
        sys.exit("Use: python3 open-custody-backup.py <backup> <recovery key file> <new folder> [<saved SHA-256>]")
    check_tools()
    backup, key_file, folder = sys.argv[1:4]
    if os.path.lexists(folder):
        stop("the new folder already exists. Name one that doesn't.")
    try:
        key = read_key(key_file)
        digest, parts = parts_of(backup)
        proven = [digest] + [hashlib.sha256(sealed).hexdigest() for part, sealed in parts if part == "main"]
        if len(sys.argv) == 5 and sys.argv[4].strip().lower() not in proven:
            stop("the backup does not have the SHA-256 that you saved.")
        files, notes = collect(parts, key)
    except OSError as error:
        stop(f"a file could not be read ({error.strerror}).")
    except Exception:
        stop("its content is damaged, or not what gbrain writes.")
    try:
        write(folder, files)
    except OSError as error:
        stop(f"the new folder could not be filled ({error.strerror}), so it was removed.")
    for name, (value, place) in files.items():
        print(f"{name}  {len(value)} bytes  {place}")
    for note in notes:
        print(note)
    if len(parts) > 1 or parts[0][0] != "main" or open(backup, "rb").read(len(MAGIC)) == MAGIC:
        print("Only the credentials were checked and opened, not the memory in this archive.")
    if len(sys.argv) == 4:
        print("No saved SHA-256 was given. The backup was made with your recovery key, but someone who once took this key's machine could have made it too.")


main()
