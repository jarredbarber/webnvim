import Foundation

/// Maximum container nesting depth permitted when decoding or scanning Msgpack frames.
public let maxMsgpackDepth = 256

/// Errors produced when encoding, decoding, or framing Msgpack wire payloads.
public enum MsgpackError: Error, Equatable, Sendable {
    case unexpectedEOF
    case invalidMarker
    case maxDepthExceeded
    case invalidUTF8
    case payloadTooLarge
    case invalidRPCFrame(String)
}

/// Standard Neovim Msgpack extension type identifiers.
public enum NeovimHandleKind: Int8, Sendable, Equatable, Hashable {
    case buffer = 0
    case window = 1
    case tabpage = 2
}

/// A Msgpack `ext` value carrying a signed 8-bit type code and raw payload bytes.
public struct MsgpackExt: Sendable, Equatable, Hashable {
    public let type: Int8
    public let data: Data

    public init(type: Int8, data: Data) {
        self.type = type
        self.data = data
    }
}

/// Dynamically typed Msgpack value supporting all wire primitives, containers, and extensions.
public enum MsgpackValue: Sendable, Equatable, Hashable {
    case `nil`
    case bool(Bool)
    case int(Int64)
    case uint(UInt64)
    case float(Float)
    case double(Double)
    case string(String)
    case binary(Data)
    case array([MsgpackValue])
    case map([MsgpackValue: MsgpackValue])
    case ext(MsgpackExt)

    /// Encodes a Neovim `Buffer`, `Window`, or `Tabpage` handle as a Msgpack `ext` value.
    public static func nvimHandle(kind: NeovimHandleKind, id: Int64) throws -> MsgpackValue {
        let payload = try MsgpackCodec.encode(.int(id))
        return .ext(MsgpackExt(type: kind.rawValue, data: payload))
    }

    public var isNil: Bool {
        if case .nil = self { return true }
        return false
    }

    public var boolValue: Bool? {
        if case .bool(let v) = self { return v }
        return nil
    }

    public var intValue: Int64? {
        switch self {
        case .int(let v):
            return v
        case .uint(let v):
            return Int64(exactly: v)
        default:
            return nil
        }
    }

    public var uintValue: UInt64? {
        switch self {
        case .uint(let v):
            return v
        case .int(let v):
            return UInt64(exactly: v)
        default:
            return nil
        }
    }

    public var doubleValue: Double? {
        switch self {
        case .double(let v):
            return v
        case .float(let v):
            return Double(v)
        case .int(let v):
            return Double(v)
        case .uint(let v):
            return Double(v)
        default:
            return nil
        }
    }

    public var stringValue: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    public var binaryValue: Data? {
        if case .binary(let d) = self { return d }
        return nil
    }

    public var arrayValue: [MsgpackValue]? {
        if case .array(let a) = self { return a }
        return nil
    }

    public var mapValue: [MsgpackValue: MsgpackValue]? {
        if case .map(let m) = self { return m }
        return nil
    }

    public var extValue: MsgpackExt? {
        if case .ext(let e) = self { return e }
        return nil
    }

    /// Extracts an integer Neovim handle ID from an `ext` handle or integer value.
    public var nvimHandleId: UInt64? {
        switch self {
        case .ext(let ext):
            if let inner = try? MsgpackCodec.decode(ext.data), let id = inner.uintValue {
                return id
            }
            var hash: UInt64 = 0xcbf2_9ce4_8422_2325
            for byte in ext.data {
                hash ^= UInt64(byte)
                hash = hash &* 0x0100_0000_01b3
            }
            return hash
        case .int(let v) where v >= 0:
            return UInt64(v)
        case .uint(let v):
            return v
        default:
            return nil
        }
    }

    public subscript(key: String) -> MsgpackValue? {
        guard case .map(let dict) = self else { return nil }
        return dict[.string(key)]
    }
}

/// Pure-Swift Msgpack encoder, decoder, and frame boundary scanner.
public enum MsgpackCodec {
    public static func encode(_ value: MsgpackValue) throws -> Data {
        var out = Data()
        try encodeValue(value, into: &out)
        return out
    }

    public static func decode(_ data: Data) throws -> MsgpackValue {
        try data.withUnsafeBytes { raw in
            var cursor = MsgpackByteCursor(buffer: raw)
            return try cursor.readValue(depth: 0)
        }
    }

    /// Returns the exact byte length of the first complete Msgpack value in `data`,
    /// or `nil` if `data` ends mid-value (partial frame).
    public static func nextFrameLength(in data: Data) throws -> Int? {
        try data.withUnsafeBytes { raw in
            var cursor = MsgpackByteCursor(buffer: raw)
            do {
                try cursor.skipValue(depth: 0)
                return cursor.position
            } catch MsgpackError.unexpectedEOF {
                return nil
            }
        }
    }

    private static func encodeValue(_ value: MsgpackValue, into out: inout Data) throws {
        switch value {
        case .nil:
            out.append(0xc0)
        case .bool(let b):
            out.append(b ? 0xc3 : 0xc2)
        case .int(let v):
            encodeInt(v, into: &out)
        case .uint(let v):
            encodeUInt(v, into: &out)
        case .float(let f):
            out.append(0xca)
            appendBigEndian(f.bitPattern, into: &out)
        case .double(let d):
            out.append(0xcb)
            appendBigEndian(d.bitPattern, into: &out)
        case .string(let s):
            let utf8 = Array(s.utf8)
            let count = utf8.count
            if count <= 31 {
                out.append(0xa0 | UInt8(count))
            } else if count <= Int(UInt8.max) {
                out.append(0xd9)
                out.append(UInt8(count))
            } else if count <= Int(UInt16.max) {
                out.append(0xda)
                appendBigEndian(UInt16(count), into: &out)
            } else if count <= Int(UInt32.max) {
                out.append(0xdb)
                appendBigEndian(UInt32(count), into: &out)
            } else {
                throw MsgpackError.payloadTooLarge
            }
            out.append(contentsOf: utf8)
        case .binary(let data):
            let count = data.count
            if count <= Int(UInt8.max) {
                out.append(0xc4)
                out.append(UInt8(count))
            } else if count <= Int(UInt16.max) {
                out.append(0xc5)
                appendBigEndian(UInt16(count), into: &out)
            } else if count <= Int(UInt32.max) {
                out.append(0xc6)
                appendBigEndian(UInt32(count), into: &out)
            } else {
                throw MsgpackError.payloadTooLarge
            }
            out.append(data)
        case .array(let elements):
            let count = elements.count
            if count <= 15 {
                out.append(0x90 | UInt8(count))
            } else if count <= Int(UInt16.max) {
                out.append(0xdc)
                appendBigEndian(UInt16(count), into: &out)
            } else if count <= Int(UInt32.max) {
                out.append(0xdd)
                appendBigEndian(UInt32(count), into: &out)
            } else {
                throw MsgpackError.payloadTooLarge
            }
            for element in elements {
                try encodeValue(element, into: &out)
            }
        case .map(let dict):
            let count = dict.count
            if count <= 15 {
                out.append(0x80 | UInt8(count))
            } else if count <= Int(UInt16.max) {
                out.append(0xde)
                appendBigEndian(UInt16(count), into: &out)
            } else if count <= Int(UInt32.max) {
                out.append(0xdf)
                appendBigEndian(UInt32(count), into: &out)
            } else {
                throw MsgpackError.payloadTooLarge
            }
            for (k, v) in dict {
                try encodeValue(k, into: &out)
                try encodeValue(v, into: &out)
            }
        case .ext(let ext):
            let count = ext.data.count
            let typeByte = UInt8(bitPattern: ext.type)
            switch count {
            case 1:
                out.append(0xd4)
                out.append(typeByte)
            case 2:
                out.append(0xd5)
                out.append(typeByte)
            case 4:
                out.append(0xd6)
                out.append(typeByte)
            case 8:
                out.append(0xd7)
                out.append(typeByte)
            case 16:
                out.append(0xd8)
                out.append(typeByte)
            case 0...Int(UInt8.max):
                out.append(0xc7)
                out.append(UInt8(count))
                out.append(typeByte)
            case (Int(UInt8.max) + 1)...Int(UInt16.max):
                out.append(0xc8)
                appendBigEndian(UInt16(count), into: &out)
                out.append(typeByte)
            case (Int(UInt16.max) + 1)...Int(UInt32.max):
                out.append(0xc9)
                appendBigEndian(UInt32(count), into: &out)
                out.append(typeByte)
            default:
                throw MsgpackError.payloadTooLarge
            }
            out.append(ext.data)
        }
    }

    private static func encodeInt(_ v: Int64, into out: inout Data) {
        if v >= 0 {
            encodeUInt(UInt64(v), into: &out)
        } else if v >= -32 {
            out.append(UInt8(bitPattern: Int8(v)))
        } else if v >= Int64(Int8.min) {
            out.append(0xd0)
            out.append(UInt8(bitPattern: Int8(v)))
        } else if v >= Int64(Int16.min) {
            out.append(0xd1)
            appendBigEndian(UInt16(bitPattern: Int16(v)), into: &out)
        } else if v >= Int64(Int32.min) {
            out.append(0xd2)
            appendBigEndian(UInt32(bitPattern: Int32(v)), into: &out)
        } else {
            out.append(0xd3)
            appendBigEndian(UInt64(bitPattern: v), into: &out)
        }
    }

    private static func encodeUInt(_ v: UInt64, into out: inout Data) {
        if v <= 0x7f {
            out.append(UInt8(v))
        } else if v <= UInt64(UInt8.max) {
            out.append(0xcc)
            out.append(UInt8(v))
        } else if v <= UInt64(UInt16.max) {
            out.append(0xcd)
            appendBigEndian(UInt16(v), into: &out)
        } else if v <= UInt64(UInt32.max) {
            out.append(0xce)
            appendBigEndian(UInt32(v), into: &out)
        } else {
            out.append(0xcf)
            appendBigEndian(v, into: &out)
        }
    }

    private static func appendBigEndian<T: FixedWidthInteger>(_ value: T, into out: inout Data) {
        var be = value.bigEndian
        withUnsafeBytes(of: &be) { bytes in
            out.append(contentsOf: bytes)
        }
    }
}

/// Incremental frame buffer for splitting partial or concatenated Msgpack messages.
public struct MsgpackStreamBuffer: Sendable {
    private var buffer = Data()

    public init() {}

    public mutating func append(_ data: Data) {
        if !data.isEmpty {
            buffer.append(data)
        }
    }

    public mutating func clear() {
        buffer.removeAll(keepingCapacity: true)
    }

    public var bufferedByteCount: Int {
        buffer.count
    }

    /// Extracts all complete Msgpack frames currently available in the buffer.
    public mutating func drainFrames() throws -> [Data] {
        var frames: [Data] = []
        var offset = 0
        let count = buffer.count

        while offset < count {
            let start = buffer.startIndex + offset
            let remaining = buffer[start..<buffer.endIndex]
            guard let frameLen = try MsgpackCodec.nextFrameLength(in: remaining) else {
                break
            }
            frames.append(Data(buffer[start..<(start + frameLen)]))
            offset += frameLen
        }

        if offset > 0 {
            if offset >= count {
                buffer.removeAll(keepingCapacity: true)
            } else {
                buffer = Data(buffer[(buffer.startIndex + offset)...])
            }
        }
        return frames
    }
}

private struct MsgpackByteCursor {
    let buffer: UnsafeRawBufferPointer
    var position: Int = 0

    var remaining: Int {
        buffer.count - position
    }

    mutating func readByte() throws -> UInt8 {
        guard position < buffer.count else {
            throw MsgpackError.unexpectedEOF
        }
        let b = buffer[position]
        position += 1
        return b
    }

    mutating func skipBytes(_ count: Int) throws {
        guard count >= 0, count <= remaining else {
            throw MsgpackError.unexpectedEOF
        }
        position += count
    }

    mutating func readSlice(_ count: Int) throws -> Data {
        guard count >= 0, count <= remaining else {
            throw MsgpackError.unexpectedEOF
        }
        let start = position
        position += count
        guard let base = buffer.baseAddress else {
            return Data()
        }
        return Data(bytes: base.advanced(by: start), count: count)
    }

    mutating func readUInt16() throws -> UInt16 {
        let b0 = UInt16(try readByte())
        let b1 = UInt16(try readByte())
        return (b0 << 8) | b1
    }

    mutating func readUInt32() throws -> UInt32 {
        let b0 = UInt32(try readByte())
        let b1 = UInt32(try readByte())
        let b2 = UInt32(try readByte())
        let b3 = UInt32(try readByte())
        return (b0 << 24) | (b1 << 16) | (b2 << 8) | b3
    }

    mutating func readUInt64() throws -> UInt64 {
        let hi = UInt64(try readUInt32())
        let lo = UInt64(try readUInt32())
        return (hi << 32) | lo
    }

    mutating func readString(_ count: Int) throws -> String {
        guard count >= 0, count <= remaining else {
            throw MsgpackError.unexpectedEOF
        }
        let start = position
        position += count
        if count == 0 {
            return ""
        }
        guard let base = buffer.baseAddress else {
            return ""
        }
        let slice = UnsafeBufferPointer(
            start: base.advanced(by: start).assumingMemoryBound(to: UInt8.self),
            count: count
        )
        guard let str = String(bytes: slice, encoding: .utf8) else {
            throw MsgpackError.invalidUTF8
        }
        return str
    }

    mutating func readValue(depth: Int) throws -> MsgpackValue {
        guard depth < maxMsgpackDepth else {
            throw MsgpackError.maxDepthExceeded
        }
        let marker = try readByte()
        switch marker {
        case 0x00...0x7f:
            return .int(Int64(marker))
        case 0x80...0x8f:
            return try readMap(count: Int(marker & 0x0f), depth: depth + 1)
        case 0x90...0x9f:
            return try readArray(count: Int(marker & 0x0f), depth: depth + 1)
        case 0xa0...0xbf:
            return .string(try readString(Int(marker & 0x1f)))
        case 0xc0:
            return .nil
        case 0xc1:
            throw MsgpackError.invalidMarker
        case 0xc2:
            return .bool(false)
        case 0xc3:
            return .bool(true)
        case 0xc4:
            return .binary(try readSlice(Int(try readByte())))
        case 0xc5:
            return .binary(try readSlice(Int(try readUInt16())))
        case 0xc6:
            return .binary(try readSlice(Int(try readUInt32())))
        case 0xc7:
            let len = Int(try readByte())
            let type = Int8(bitPattern: try readByte())
            return .ext(MsgpackExt(type: type, data: try readSlice(len)))
        case 0xc8:
            let len = Int(try readUInt16())
            let type = Int8(bitPattern: try readByte())
            return .ext(MsgpackExt(type: type, data: try readSlice(len)))
        case 0xc9:
            let len = Int(try readUInt32())
            let type = Int8(bitPattern: try readByte())
            return .ext(MsgpackExt(type: type, data: try readSlice(len)))
        case 0xca:
            return .float(Float(bitPattern: try readUInt32()))
        case 0xcb:
            return .double(Double(bitPattern: try readUInt64()))
        case 0xcc:
            return .int(Int64(try readByte()))
        case 0xcd:
            return .int(Int64(try readUInt16()))
        case 0xce:
            return .int(Int64(try readUInt32()))
        case 0xcf:
            let raw = try readUInt64()
            if let signed = Int64(exactly: raw) {
                return .int(signed)
            }
            return .uint(raw)
        case 0xd0:
            return .int(Int64(Int8(bitPattern: try readByte())))
        case 0xd1:
            return .int(Int64(Int16(bitPattern: try readUInt16())))
        case 0xd2:
            return .int(Int64(Int32(bitPattern: try readUInt32())))
        case 0xd3:
            return .int(Int64(bitPattern: try readUInt64()))
        case 0xd4:
            let type = Int8(bitPattern: try readByte())
            return .ext(MsgpackExt(type: type, data: try readSlice(1)))
        case 0xd5:
            let type = Int8(bitPattern: try readByte())
            return .ext(MsgpackExt(type: type, data: try readSlice(2)))
        case 0xd6:
            let type = Int8(bitPattern: try readByte())
            return .ext(MsgpackExt(type: type, data: try readSlice(4)))
        case 0xd7:
            let type = Int8(bitPattern: try readByte())
            return .ext(MsgpackExt(type: type, data: try readSlice(8)))
        case 0xd8:
            let type = Int8(bitPattern: try readByte())
            return .ext(MsgpackExt(type: type, data: try readSlice(16)))
        case 0xd9:
            return .string(try readString(Int(try readByte())))
        case 0xda:
            return .string(try readString(Int(try readUInt16())))
        case 0xdb:
            return .string(try readString(Int(try readUInt32())))
        case 0xdc:
            return try readArray(count: Int(try readUInt16()), depth: depth + 1)
        case 0xdd:
            return try readArray(count: Int(try readUInt32()), depth: depth + 1)
        case 0xde:
            return try readMap(count: Int(try readUInt16()), depth: depth + 1)
        case 0xdf:
            return try readMap(count: Int(try readUInt32()), depth: depth + 1)
        case 0xe0...0xff:
            return .int(Int64(Int8(bitPattern: marker)))
        default:
            throw MsgpackError.invalidMarker
        }
    }

    private mutating func readArray(count: Int, depth: Int) throws -> MsgpackValue {
        guard count <= remaining else {
            throw MsgpackError.unexpectedEOF
        }
        var items: [MsgpackValue] = []
        items.reserveCapacity(min(count, remaining))
        for _ in 0..<count {
            items.append(try readValue(depth: depth))
        }
        return .array(items)
    }

    private mutating func readMap(count: Int, depth: Int) throws -> MsgpackValue {
        guard count * 2 <= remaining else {
            throw MsgpackError.unexpectedEOF
        }
        var dict: [MsgpackValue: MsgpackValue] = [:]
        dict.reserveCapacity(min(count, remaining / 2))
        for _ in 0..<count {
            let key = try readValue(depth: depth)
            let val = try readValue(depth: depth)
            dict[key] = val
        }
        return .map(dict)
    }

    mutating func skipValue(depth: Int) throws {
        guard depth < maxMsgpackDepth else {
            throw MsgpackError.maxDepthExceeded
        }
        let marker = try readByte()
        switch marker {
        case 0x00...0x7f, 0xc0, 0xc2, 0xc3, 0xe0...0xff:
            return
        case 0xc1:
            throw MsgpackError.invalidMarker
        case 0x80...0x8f:
            let count = Int(marker & 0x0f)
            for _ in 0..<(count * 2) {
                try skipValue(depth: depth + 1)
            }
        case 0x90...0x9f:
            let count = Int(marker & 0x0f)
            for _ in 0..<count {
                try skipValue(depth: depth + 1)
            }
        case 0xa0...0xbf:
            try skipBytes(Int(marker & 0x1f))
        case 0xc4, 0xd9:
            try skipBytes(Int(try readByte()))
        case 0xc5, 0xda:
            try skipBytes(Int(try readUInt16()))
        case 0xc6, 0xdb:
            try skipBytes(Int(try readUInt32()))
        case 0xc7:
            let len = Int(try readByte())
            _ = try readByte()
            try skipBytes(len)
        case 0xc8:
            let len = Int(try readUInt16())
            _ = try readByte()
            try skipBytes(len)
        case 0xc9:
            let len = Int(try readUInt32())
            _ = try readByte()
            try skipBytes(len)
        case 0xca, 0xce, 0xd2:
            try skipBytes(4)
        case 0xcb, 0xcf, 0xd3:
            try skipBytes(8)
        case 0xcc, 0xd0:
            try skipBytes(1)
        case 0xcd, 0xd1:
            try skipBytes(2)
        case 0xd4:
            try skipBytes(2)
        case 0xd5:
            try skipBytes(3)
        case 0xd6:
            try skipBytes(5)
        case 0xd7:
            try skipBytes(9)
        case 0xd8:
            try skipBytes(17)
        case 0xdc:
            let count = Int(try readUInt16())
            for _ in 0..<count {
                try skipValue(depth: depth + 1)
            }
        case 0xdd:
            let count = Int(try readUInt32())
            for _ in 0..<count {
                try skipValue(depth: depth + 1)
            }
        case 0xde:
            let count = Int(try readUInt16())
            for _ in 0..<(count * 2) {
                try skipValue(depth: depth + 1)
            }
        case 0xdf:
            let count = Int(try readUInt32())
            for _ in 0..<(count * 2) {
                try skipValue(depth: depth + 1)
            }
        default:
            throw MsgpackError.invalidMarker
        }
    }
}
