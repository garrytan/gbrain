"""Opens a gbrain credential backup without gbrain. Needs Python 3.9 or later and age 1.3 or later.

python3 -I open-custody-backup.py <backup> <recovery key file> <new folder> [<saved SHA-256>]

<backup> is a credentials backup or a whole `gbrain backup` archive. The script checks that it was made with your
recovery key, opens everything in memory, and only then writes the credentials. They go to <new folder>.unfinished,
which gets its real name when every file is complete.

When it is stopped or fails, it deletes only files that it wrote itself and still holds open, and nothing at all after the
first thing that looks different. Before each delete it moves the file to a new random name and looks at it there. So a
file that another program put in its place at the last moment is recognized, and gets its name back. So does a file that
another program still has open, also one that only reads it, or when the system can't say whether one has, as on a network
disk. After a kill, <new folder>.unfinished stays and can hold readable secrets: look at it, then delete it. A file in there
whose name starts with .checking- was moved for that look. The end of its name is what it was called.
Any program that runs as you can read these files. The script can't see or stop such a program.

It stops before it writes when another user of the computer can change a folder or link on the way to <new folder>. A new
folder directly in /tmp is fine. It also stops on a disk where others could read the files whatever their permissions say,
such as a network disk.

Exit 0: everything in the backup was opened. Exit 1: nothing was written, or the output says what is missing.
"""
import base64, ctypes, errno, fcntl, grp, hashlib, hmac, json, os, platform, pwd, re, resource, signal, stat, struct, subprocess, sys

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
TRANSLATED = {"cifs", "smb3", "smbfs", "afpfs", "webdav", "drvfs", "9p", "virtiofs", "fakeowner", "osxfs", "vboxsf", "prl_fs"}
"""Disks where Windows, a server or the host of a container decides who can read. The permissions shown there mean nothing."""
WHOLE = set()
"""The files that were written to their end."""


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
    try:
        with open(path, encoding="utf-8") as file:
            text, mode = file.read(65537), os.fstat(file.fileno()).st_mode
    except OSError as error:
        stop(f"the key file could not be read ({error.strerror}).")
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


def is_shared(path, now):
    """Whether anybody but this user and root can change what is in a folder. LookupError when that can't be told."""
    me, group = os.geteuid(), now.st_gid
    if sys.platform == "darwin" and re.search(r"^ \d+: .* allow .*\b(write|append|add_file|add_subdirectory|delete|delete_child|writesecurity|chown)\b", subprocess.run(["/bin/ls", "-lde", path], capture_output=True, text=True).stdout, re.M):
        return True
    if now.st_mode & stat.S_ISVTX or not now.st_mode & 0o022:
        return False
    if now.st_mode & 0o002 or hasattr(os, "listxattr") and "system.posix_acl_access" in os.listxattr(path):
        return True
    try:
        members = grp.getgrgid(group).gr_mem
    except KeyError:
        members = []
    if set(members) - {"root", pwd.getpwuid(me).pw_name} or any(user.pw_gid == group and user.pw_uid not in (0, me) for user in pwd.getpwall()):
        return True
    if group not in (0, me):
        raise LookupError
    return False


def changeable(path):
    """The first step to a folder, through every link, that another user can change. Each step is looked at before the next."""
    above = os.path.dirname(path)
    found = changeable(above) if above != path else None
    if found:
        return found
    now = os.lstat(path)
    if now.st_uid not in (0, os.geteuid(), os.stat("/").st_uid):
        return path
    if stat.S_ISLNK(now.st_mode):
        return changeable(os.path.join(above, os.readlink(path)))
    return path if is_shared(path, now) else None


def private(place):
    now = os.fstat(place)
    return stat.S_ISDIR(now.st_mode) and stat.S_IMODE(now.st_mode) & ~stat.S_ISGID == 0o700 and now.st_uid == os.geteuid()


def is_mine(name, place, made, files, at=None):
    """Whether the file at a name is the one that is open here, with exactly what was written. While it is open, no other file can have its number. Only a file that is not in WHOLE yet can be cut short."""
    now = os.pread(made[name], len(files[name]) + 1, 0)
    mine, there = os.fstat(made[name]), os.stat(at or name, dir_fd=place, follow_symlinks=False)
    return stat.S_ISREG(there.st_mode) and there.st_nlink == 1 and os.path.samestat(mine, there) and (now == files[name] or name not in WHOLE and files[name].startswith(now))


def volume_of(fd):
    """The flags and the kind of the Mac disk that an open file is on."""
    system, volume = ctypes.CDLL(None), ctypes.create_string_buffer(4096)
    if getattr(system, "fstatfs" if platform.machine() == "arm64" else "fstatfs$INODE64")(fd, volume):
        raise LookupError
    return int.from_bytes(volume.raw[64:68], "little"), volume.raw[72:88].split(b"\0")[0].decode()


def mount_of(fd):
    """Where the Linux disk that an open file is on is mounted, its kind, where it comes from, and its options."""
    with open(f"/proc/self/fdinfo/{fd}") as info, open("/proc/self/mountinfo") as mounts:
        mount = re.search(r"mnt_id:\s*(\d+)", info.read())[1]
        here, disk = next(line for line in mounts if line.split()[0] == mount).split(" - ")
    kind, source, options = (disk.split() + [""])[:3]
    return here.split()[4], kind, source, options.split(",")


def is_open_to_others(place):
    """Whether others can read a new folder although its permissions say that only its owner can. The disk that the system itself runs from is trusted like the system. Any error means that it can't be told."""
    if sys.platform == "darwin":
        flags, kind = volume_of(place)
        listed = subprocess.run(["/bin/ls", "-lde", path_of(place)], capture_output=True, text=True, check=True).stdout
        return bool(flags & 0x200000) or not flags & 0x1000 or kind in TRANSLATED or re.search(r"^ \d+: ", listed, re.M) is not None
    at, kind, _, options = mount_of(place)
    if at != "/" and (is_network(place) or kind in TRANSLATED or kind.startswith("fuse") and "allow_other" in options and "default_permissions" not in options):
        return True
    for name in ("system.nfs4_acl", "system.nfs4_acl_xdr"):
        try:
            entries = os.getxattr(place, name)
        except OSError as error:
            if error.errno in (errno.ENODATA, errno.EOPNOTSUPP):
                continue
            raise
        at = 4
        for _ in range(int.from_bytes(entries[:4], "big")):
            allows, _, rights, length = struct.unpack_from(">4I", entries, at)
            if allows == 0 and rights & 1 and entries[at + 16 : at + 16 + length] != b"OWNER@":
                return True
            at += 16 + (length + 3) // 4 * 4
    return False


def is_network(fd):
    """Whether another computer can have this Linux disk mounted too. A disk that a program serves can be anything, so it counts."""
    _, kind, source, _ = mount_of(fd)
    network = {"nfs", "nfs4", "cifs", "smb3", "ceph", "afs", "lustre", "gpfs", "beegfs", "glusterfs", "gfs2", "ocfs2"}
    return kind in network or kind.startswith("fuse") and kind not in {"fuseblk", "fuse.fuse-overlayfs"} or re.search(r":(?!\\)", source) is not None


def nobody_writes(fd):
    """Whether no other program has this file open. Yes only when the system says so. On Linux it then also holds up every program that opens the file, until this script lets go of it."""
    try:
        if sys.platform.startswith("linux"):
            if is_network(fd):
                return False
            fcntl.fcntl(fd, fcntl.F_SETSIG, signal.SIGURG)
            fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_WRLCK)
            return True
        system, found = ctypes.CDLL(None), (ctypes.c_int * 1024)()
        # On a network disk another computer can have it open, which nobody here can see.
        if not volume_of(fd)[0] & 0x1000:
            return False
        size = system.proc_listpidspath(1, 0, fcntl.fcntl(fd, 50, bytes(1024)), 2, found, ctypes.sizeof(found))
        return 0 <= size < ctypes.sizeof(found) and set(found[: size // 4]) <= {0, os.getpid()}
    except Exception:
        return False


def nobody_waits(fd):
    return not sys.platform.startswith("linux") or fcntl.fcntl(fd, fcntl.F_GETLEASE) == fcntl.F_WRLCK


def delete(name, place, made, files):
    """Deletes one file, but only under a new random name and after a look at it there. What isn't ours, or what somebody can still write into, gets its name back, never over another file."""
    aside = f".checking-{os.urandom(16).hex()}-{name}"
    os.rename(name, aside, src_dir_fd=place, dst_dir_fd=place)
    mine = False
    try:
        mine = nobody_writes(made[name]) and is_mine(name, place, made, files, aside) and nobody_waits(made[name])
    finally:
        if mine:
            os.unlink(aside, dir_fd=place)
            os.close(made.pop(name))
        else:
            os.link(aside, name, src_dir_fd=place, dst_dir_fd=place, follow_symlinks=False)
            os.unlink(aside, dir_fd=place)
    return mine


def all_mine(parent, work, place, made, files):
    """Whether the folder holds exactly the files that were written, each with exactly its bytes."""
    return is_here(parent, work, place) and sorted(os.listdir(place)) == sorted(made) and all(is_mine(name, place, made, files) for name in made)


def is_here(parent, work, place):
    return os.path.samestat(os.fstat(place), os.stat(work, dir_fd=parent, follow_symlinks=False))


def clean(parent, work, place, made, files):
    """Everything is looked at first, and each thing again right before it goes. The first difference ends it."""
    def here():
        return is_here(parent, work, place)

    left = all_mine(parent, work, place, made, files)
    for name in list(made) if left else ():
        left = here() and private(place) and is_mine(name, place, made, files) and delete(name, place, made, files)
        if not left:
            break
    if not left or not here():
        raise OSError
    os.rmdir(work, dir_fd=parent)


def path_of(fd):
    """Where an open folder really is, whatever a link that led there says by now."""
    return os.fsdecode(fcntl.fcntl(fd, 50, bytes(1024)).rstrip(b"\0")) if sys.platform == "darwin" else os.readlink(f"/proc/self/fd/{fd}")


def write(folder, files):
    """Returns where the files really are, or None when that can't be found out. Signals are held back here and looked at between two files, so no file is ever made without being known."""
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    wanted = len(files) + 64
    if soft != resource.RLIM_INFINITY and soft < wanted:
        need(hard == resource.RLIM_INFINITY or hard >= wanted, f"this needs {wanted} open files at once, and the system allows fewer.")
        resource.setrlimit(resource.RLIMIT_NOFILE, (wanted, hard))
    signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
    path, made = folder + ".unfinished", {}
    work, parent = os.path.basename(path), os.open(os.path.dirname(path), os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.mkdir(work, 0o700, dir_fd=parent)
    except FileExistsError:
        stop(f"an earlier run was cut off. {shown(path)} can hold readable secrets. Delete it only after you looked into it, because something else can have put it there. Move away what you want to keep. Then run this again.")
    place = os.open(work, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        need(private(place), "that disk doesn't keep a folder to your account. Name a new folder on this computer's own disk.")
        try:
            others = is_open_to_others(place)
        except Exception:
            others = print("The script can't tell whether others can read files on that disk. If it is this computer's own disk, that doesn't matter. Otherwise delete the new folder afterwards, and run this again with one directly in /tmp.")
        need(not others, "others can read files on that disk, whatever its permissions say. It is a network disk or an outside drive, another system shares it, or an access list lets others in. Name a new folder directly in /tmp, or another one on this computer's own disk.")
        for name, content in files.items():
            made[name] = os.open(name, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=place)
            with open(made[name], "wb", closefd=False) as out:
                out.write(content)
            WHOLE.add(name)
            os.fsync(made[name])
            if signal.sigpending() & set(SIGNALS):
                interrupted()
        need(not os.path.lexists(folder), "something else made the new folder in the meantime.")
        need(all_mine(parent, work, place, made, files), "another program changed the new files before they were finished.")
        os.rename(work, os.path.basename(folder), src_dir_fd=parent, dst_dir_fd=parent)
    except BaseException:
        try:
            clean(parent, work, place, made, files)
        except OSError:
            sys.exit(f"Stopped: {shown(path)} is still there and can hold readable secrets. Something in it is not what this script wrote, could not be checked or deleted, or is open in another program. Look at it, then delete it. A name that starts with .checking- ends in what that file was called.")
        raise
    try:
        return path_of(place)
    except OSError:
        return None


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
        step = changeable(os.path.dirname(folder))
    except (OSError, LookupError, RecursionError):
        step = print("The script can't tell whether another user of this computer can change a folder on the way to the new one. If nobody else uses it, that doesn't matter. Otherwise a new folder directly in /tmp is the safe way.")
    need(step is None, f"another user of this computer can change {shown(step or '')}, so the files could land somewhere else. Name a folder that only you can change, or a new one directly in /tmp.")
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
        stop(f"the backup could not be read ({error.strerror}).")
    except Exception:
        stop("its content is damaged, or not what gbrain writes.")
    real = folder
    if files:
        try:
            real = write(folder, files)
        except OSError as error:
            stop(f"the new folder could not be filled ({error.strerror}). Name another one, for example a new folder directly in /tmp.")
    print("\n".join(lines))
    if files:
        print(f"The files are in {shown(real or folder)}.")
    if real != folder:
        print("That is not the path that you typed. A link led there. If you don't know this place, or it is shared or kept in Git, delete the files there." if real else "The script can't tell whether a link led somewhere else. Look whether the files are there.")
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
