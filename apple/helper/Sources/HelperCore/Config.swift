import Darwin
import Foundation

/// The app this code runs in. Its config folder, log, attachment folder and keychain item are named after it.
public enum HelperIdentity {
    private static let lock = NSLock()
    private static var names = (app: "GBrain Helper", bundle: "io.gbrain.apple-helper", executable: "gbrain-apple-helper")
    private static var isChosen = false
    /// The programs `swift test` runs tests in. Only there do the names above stand in for a call to `use`.
    private static let testRunners: Set<String> = ["swiftpm-testing-helper", "xctest"]

    public static var appName: String { current().app }
    public static var bundleId: String { current().bundle }
    public static var executable: String { current().executable }

    /// Every program that includes HelperCore calls this first, in every process it starts, and stops if it doesn't. The names can't
    /// change afterwards, so one app's files never end up half under another's name.
    public static func use(appName: String, bundleId: String, executable: String) {
        lock.lock()
        defer { lock.unlock() }
        guard !isChosen else { fatalError("HelperIdentity.use must be called only once") }
        for name in [appName, bundleId, executable] where name.isEmpty || name.hasPrefix(".") || name.contains("/") {
            fatalError("HelperIdentity.use needs names that can be file names")
        }
        names = (appName, bundleId, executable)
        isChosen = true
    }

    private static func current() -> (app: String, bundle: String, executable: String) {
        lock.lock()
        defer { lock.unlock() }
        guard isChosen || testRunners.contains(ProcessInfo.processInfo.processName) else {
            fatalError("\(ProcessInfo.processInfo.processName) includes HelperCore without calling HelperIdentity.use first, so it would use GBrain Helper's files and keychain item")
        }
        return names
    }
}

public struct ConfigError: Error, CustomStringConvertible {
    public let description: String
}

public struct TokenEntry: Codable, Equatable {
    public var name: String
    public var verifier: String
    public var scopes: [String]

    public init(name: String, verifier: String, scopes: [String]) {
        self.name = name
        self.verifier = verifier
        self.scopes = scopes
    }
}

public struct SourceSetting: Codable, Equatable {
    public var enabled: Bool

    public init(enabled: Bool) {
        self.enabled = enabled
    }
}

public struct TailnetSetting: Codable, Equatable {
    public var host: String?
    public var allowedPeers: [String]

    enum CodingKeys: String, CodingKey {
        case host
        case allowedPeers = "allowed_peers"
    }

    public init(host: String? = nil, allowedPeers: [String]) {
        self.host = host
        self.allowedPeers = allowedPeers
    }
}

public struct ListenSetting: Codable, Equatable {
    public var tailnet: TailnetSetting?

    public init(tailnet: TailnetSetting?) {
        self.tailnet = tailnet
    }
}

public struct SendSetting: Codable, Equatable {
    public var enabled: Bool

    public init(enabled: Bool) {
        self.enabled = enabled
    }
}

/// The one token that one other machine may read attachments with. The token can do nothing else.
public struct RemoteAttachmentsSetting: Codable, Equatable {
    public var token: String
    public var address: String

    public init(token: String, address: String) {
        self.token = token
        self.address = address
    }
}

/// Which tokens may read attachments. A block of its own, so a helper from before it still accepts the config and ignores it.
public struct AttachmentsSetting: Codable, Equatable {
    public var tokens: [String]
    public var remote: RemoteAttachmentsSetting?

    public init(tokens: [String], remote: RemoteAttachmentsSetting? = nil) {
        self.tokens = tokens
        self.remote = remote
    }
}

public struct Config: Codable, Equatable {
    public var port: Int
    public var tokens: [TokenEntry]
    public var sources: [String: SourceSetting]
    public var dbPath: String?
    public var listen: ListenSetting?
    public var send: SendSetting?
    public var contactsWrite: ContactsWriteSetting?
    public var attachments: AttachmentsSetting?

    enum CodingKeys: String, CodingKey {
        case port, tokens, sources, listen, send, attachments
        case dbPath = "db_path"
        case contactsWrite = "contacts_write"
    }

    public init(port: Int, tokens: [TokenEntry] = [], sources: [String: SourceSetting] = [:], dbPath: String? = nil,
                listen: ListenSetting? = nil, send: SendSetting? = nil, contactsWrite: ContactsWriteSetting? = nil,
                attachments: AttachmentsSetting? = nil) {
        self.port = port
        self.tokens = tokens
        self.sources = sources
        self.dbPath = dbPath
        self.listen = listen
        self.send = send
        self.contactsWrite = contactsWrite
        self.attachments = attachments
    }

    public mutating func allowAttachments(token name: String) throws {
        guard let entry = tokens.first(where: { $0.name == name }) else { throw ConfigError(description: "no token named \(name)") }
        guard entry.scopes.contains(SourceCatalog.readScope("imessage")) else {
            throw ConfigError(description: "token \(name) can't read messages, so it can't read attachments; it needs the \(SourceCatalog.readScope("imessage")) scope")
        }
        attachments = AttachmentsSetting(tokens: (attachments?.tokens ?? []).filter { $0 != name } + [name], remote: attachments?.remote)
    }

    /// Lets one other machine read attachments with this token, in place of any machine named before. Turns the iMessage source on if it was off; returns whether it did.
    public mutating func allowAttachments(token name: String, from address: String) throws -> Bool {
        guard let entry = tokens.first(where: { $0.name == name }) else { throw ConfigError(description: "no token named \(name)") }
        guard entry.scopes.isEmpty, tokens.filter({ $0.verifier.lowercased() == entry.verifier.lowercased() }).count == 1 else {
            throw ConfigError(description: "another machine needs a token that is used for nothing else; make a new one, and save it with token add and no --scope")
        }
        guard let machine = IPv4.parse(address), IPv4.isTailnet(machine) else {
            throw ConfigError(description: "--from must be the other machine's Tailscale IPv4 address (100.64.0.0/10)")
        }
        guard listen?.tailnet?.allowedPeers.contains(where: { IPv4.parse($0) == machine }) == true else {
            throw ConfigError(description: "\(address) isn't in listen.tailnet.allowed_peers; add it to the config, restart the helper, then run this again")
        }
        let isOff = sources["imessage"]?.enabled != true
        if isOff, let reader = tokens.first(where: { $0.scopes.contains(SourceCatalog.readScope("imessage")) }) {
            throw ConfigError(description: "the iMessage source is off, and turning it on would also let the token \(reader.name) read messages on this Mac; set sources.imessage.enabled to true yourself, or remove that token, then run this again")
        }
        sources["imessage"] = SourceSetting(enabled: true)
        attachments = AttachmentsSetting(tokens: attachments?.tokens ?? [], remote: RemoteAttachmentsSetting(token: name, address: IPv4.string(machine)))
        return isOff
    }

    /// Adds a token, or replaces the one with its name. A different token doesn't inherit attachment reading; returns whether it was taken away.
    public mutating func replaceToken(_ entry: TokenEntry) -> Bool {
        let isRemote = attachments?.remote?.token == entry.name
        let isAllowed = isRemote || attachments?.tokens.contains(entry.name) == true
        let isSame = !(isRemote && !entry.scopes.isEmpty) && tokens.contains { $0.name == entry.name && $0.verifier.lowercased() == entry.verifier.lowercased() }
        tokens.removeAll { $0.name == entry.name }
        tokens.append(entry)
        guard isAllowed, !isSame else { return false }
        stopAttachments(token: entry.name)
        return true
    }

    public mutating func stopAttachments(token name: String?) {
        let left = name == nil ? [] : (attachments?.tokens ?? []).filter { $0 != name }
        let remote = name == nil || attachments?.remote?.token == name ? nil : attachments?.remote
        attachments = left.isEmpty && remote == nil ? nil : AttachmentsSetting(tokens: left, remote: remote)
    }

    public static func sendSwitchedOn(path: String) -> Bool {
        (try? load(path: path))?.send?.enabled ?? false
    }

    public static var defaultDirectory: String { NSHomeDirectory() + "/Library/Application Support/\(HelperIdentity.appName)" }
    public static var defaultPath: String { defaultDirectory + "/config.json" }
    public static var defaultDBPath: String { NSHomeDirectory() + "/Library/Messages/chat.db" }

    public static func load(path: String) throws -> Config {
        guard let data = FileManager.default.contents(atPath: path) else {
            throw ConfigError(description: "no config at \(path)")
        }
        do {
            return try JSONDecoder().decode(Config.self, from: data)
        } catch {
            throw ConfigError(description: "config at \(path) is not valid JSON for \(HelperIdentity.executable)")
        }
    }

    public func validated() throws -> ValidatedConfig {
        guard (1024...65535).contains(port) else { throw ConfigError(description: "port must be 1024-65535") }
        var remote: (token: String, machine: UInt32)?
        if let setting = attachments?.remote {
            guard let machine = IPv4.parse(setting.address), IPv4.isTailnet(machine) else {
                throw ConfigError(description: "attachments.remote.address must be a Tailscale IPv4 address (100.64.0.0/10)")
            }
            remote = (setting.token, machine)
        }
        var grants: [TokenGrant] = []
        var names = Set<String>()
        for entry in tokens {
            guard !entry.name.isEmpty, names.insert(entry.name).inserted else {
                throw ConfigError(description: "every token needs a unique, non-empty name")
            }
            guard let verifier = Token.verifier(fromHex: entry.verifier) else {
                throw ConfigError(description: "token \(entry.name): verifier must be the token's sha256 as 64 hex characters")
            }
            for scope in entry.scopes where !SourceCatalog.scopes.contains(scope) {
                throw ConfigError(description: "token \(entry.name): unknown scope \(scope)")
            }
            let onlyFrom = remote?.token == entry.name && entry.scopes.isEmpty ? remote?.machine : nil
            let readsAttachments = onlyFrom != nil || attachments?.tokens.contains(entry.name) == true
            grants.append(TokenGrant(name: entry.name, verifier: verifier, scopes: Set(entry.scopes + (readsAttachments ? [AttachmentReader.scope] : [])), onlyFrom: onlyFrom))
        }
        for id in sources.keys where !SourceCatalog.ids.contains(id) {
            throw ConfigError(description: "unknown source \(id)")
        }
        let enabled = Set(sources.filter { $0.value.enabled }.map(\.key))
        var tailnetHost: UInt32?
        var tailnetPeers = Set<UInt32>()
        if let tailnet = listen?.tailnet {
            if let host = tailnet.host {
                guard let parsed = IPv4.parse(host), IPv4.isTailnet(parsed) else {
                    throw ConfigError(description: "listen.tailnet.host must be this Mac's Tailscale IPv4 address (100.64.0.0/10)")
                }
                tailnetHost = parsed
            }
            guard !tailnet.allowedPeers.isEmpty else { throw ConfigError(description: "listen.tailnet.allowed_peers must name at least one peer") }
            for peer in tailnet.allowedPeers {
                guard let parsed = IPv4.parse(peer), IPv4.isTailnet(parsed) else {
                    throw ConfigError(description: "listen.tailnet.allowed_peers: \(peer) is not a Tailscale IPv4 address (100.64.0.0/10)")
                }
                tailnetPeers.insert(parsed)
            }
        }
        var writePolicy = ContactsWritePolicy.off
        if let write = contactsWrite {
            var keys: [String: [UInt8]] = [:]
            for key in write.ownerKeys {
                guard !key.name.isEmpty, keys[key.name] == nil, let raw = Base64URL.decode(key.publicKey), raw.count == 32 else {
                    throw ConfigError(description: "contacts_write.owner_keys: every key needs a unique name and a 32-byte Ed25519 public key in base64url")
                }
                keys[key.name] = raw
            }
            let limits = write.limits ?? .standard
            guard [limits.newCards, limits.deletes, limits.edits].allSatisfy({ (0...ContactsWriter.maxChanges * 10).contains($0) }) else {
                throw ConfigError(description: "contacts_write.limits must each be 0 to \(ContactsWriter.maxChanges * 10)")
            }
            writePolicy = ContactsWritePolicy(enabled: write.enabled, ownerKeys: keys, limits: limits)
        }
        return ValidatedConfig(port: UInt16(port), grants: grants, enabled: enabled, dbPath: dbPath ?? Config.defaultDBPath,
                               tailnet: listen?.tailnet == nil ? nil : TailnetListen(host: tailnetHost, peers: tailnetPeers), contactsWrite: writePolicy)
    }

    public func write(path: String) throws {
        let directory = (path as NSString).deletingLastPathComponent
        try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        try Self.writePrivate(try encoder.encode(self), path: path)
    }

    /// Changes with every save, also when the content stays the same.
    public static func stamp(path: String) -> String? {
        var info = stat()
        guard lstat(path, &info) == 0 else { return nil }
        return "\(info.st_ino) \(info.st_mtimespec.tv_sec) \(info.st_mtimespec.tv_nsec) \(info.st_ctimespec.tv_sec) \(info.st_ctimespec.tv_nsec)"
    }

    public static func writePrivate(_ data: Data, path: String) throws {
        let temp = path + ".tmp-\(getpid())-\(UUID().uuidString)"
        let fd = Darwin.open(temp, O_WRONLY | O_CREAT | O_EXCL, 0o600)
        guard fd >= 0 else { throw ConfigError(description: "could not write \(path)") }
        let written = data.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, $0.count) }
        let synced = fsync(fd) == 0
        close(fd)
        guard written == data.count, synced, rename(temp, path) == 0 else {
            unlink(temp)
            throw ConfigError(description: "could not write \(path)")
        }
    }
}

public final class LiveGrants {
    let path: String
    let lock = NSLock()
    var loaded = false
    var stamp: FileStamp?
    var grants: [TokenGrant] = []
    var enabled: Set<String> = []
    var write = ContactsWritePolicy.off

    public init(path: String) {
        self.path = path
    }

    public func current() -> [TokenGrant] {
        reload().grants
    }

    public func enabledSources() -> Set<String> {
        reload().enabled
    }

    public func contactsWrite() -> ContactsWritePolicy {
        _ = reload()
        lock.lock()
        defer { lock.unlock() }
        return write
    }

    func reload() -> (grants: [TokenGrant], enabled: Set<String>) {
        lock.lock()
        defer { lock.unlock() }
        let now = FileStamp(path: path)
        if loaded && now == stamp { return (grants, enabled) }
        loaded = true
        stamp = now
        do {
            let config = try Config.load(path: path).validated()
            grants = config.grants
            enabled = config.enabled
            write = config.contactsWrite
            Log.line("config loaded: \(grants.count) token(s)")
        } catch {
            grants = []
            enabled = []
            write = .off
            Log.line("config unreadable, refusing every token until it is fixed: \(error)")
        }
        return (grants, enabled)
    }
}

struct FileStamp: Equatable {
    let device: Int64
    let inode: UInt64
    let size: Int64
    let seconds: Int
    let nanoseconds: Int

    init?(path: String) {
        var info = stat()
        guard stat(path, &info) == 0 else { return nil }
        device = Int64(info.st_dev)
        inode = UInt64(info.st_ino)
        size = Int64(info.st_size)
        seconds = Int(info.st_mtimespec.tv_sec)
        nanoseconds = Int(info.st_mtimespec.tv_nsec)
    }
}

public struct TailnetListen: Equatable {
    public let host: UInt32?
    public let peers: Set<UInt32>
}

public struct ValidatedConfig {
    public let port: UInt16
    public let grants: [TokenGrant]
    public let enabled: Set<String>
    public let dbPath: String
    public let tailnet: TailnetListen?
    public let contactsWrite: ContactsWritePolicy
}
