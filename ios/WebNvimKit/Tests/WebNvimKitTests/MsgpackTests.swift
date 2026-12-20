import Foundation
import Testing
@testable import WebNvimKit

@Suite("Msgpack and RPC framing")
struct MsgpackTests {
    @Test("Primitives round-trip")
    func primitivesRoundTrip() throws {
        let values: [MsgpackValue] = [
            .nil,
            .bool(false),
            .bool(true),
            .int(0),
            .int(127),
            .int(-1),
            .int(-32),
            .int(-33),
            .int(Int64(Int16.min)),
            .int(Int64(Int32.min)),
            .int(Int64.min),
            .int(Int64.max),
            .uint(UInt64(Int64.max) + 1),
            .uint(UInt64.max),
            .float(1.5),
            .double(3.141592653589793),
            .string(""),
            .string("redraw"),
            .string(String(repeating: "a", count: 40)),
            .string(String(repeating: "b", count: 300)),
            .binary(Data([0x00, 0x01, 0xff])),
            .binary(Data(repeating: 0xab, count: 300)),
        ]

        for value in values {
            let encoded = try MsgpackCodec.encode(value)
            let decoded = try MsgpackCodec.decode(encoded)
            #expect(decoded == value)
        }
    }

    @Test("Arrays and maps round-trip")
    func arraysAndMapsRoundTrip() throws {
        let longArray = (0..<20).map { MsgpackValue.int(Int64($0)) }
        var largeMap: [MsgpackValue: MsgpackValue] = [:]
        for i in 0..<20 {
            largeMap[.string("k\(i)")] = .int(Int64(i))
        }

        let value: MsgpackValue = .map([
            .string("arr"): .array(longArray),
            .string("nested"): .map([
                .int(1): .bool(true),
                .string("rgb"): .bool(true),
                .string("ext_linegrid"): .bool(true),
            ]),
            .string("large"): .map(largeMap),
        ])

        let encoded = try MsgpackCodec.encode(value)
        let decoded = try MsgpackCodec.decode(encoded)
        #expect(decoded == value)
    }

    @Test("Extension types and Neovim handles round-trip")
    func extensionAndNeovimHandlesRoundTrip() throws {
        for size in [1, 2, 4, 8, 16, 3, 20] {
            let ext = MsgpackExt(type: 7, data: Data(0..<UInt8(size)))
            let encoded = try MsgpackCodec.encode(.ext(ext))
            let decoded = try MsgpackCodec.decode(encoded)
            #expect(decoded == .ext(ext))
        }

        let bufHandle = try MsgpackValue.nvimHandle(kind: .buffer, id: 12)
        let winHandle = try MsgpackValue.nvimHandle(kind: .window, id: 1003)
        let tabHandle = try MsgpackValue.nvimHandle(kind: .tabpage, id: 2)

        let decodedBuf = try MsgpackCodec.decode(try MsgpackCodec.encode(bufHandle))
        let decodedWin = try MsgpackCodec.decode(try MsgpackCodec.encode(winHandle))
        let decodedTab = try MsgpackCodec.decode(try MsgpackCodec.encode(tabHandle))

        #expect(decodedBuf.nvimHandleId == 12)
        #expect(decodedWin.nvimHandleId == 1003)
        #expect(decodedTab.nvimHandleId == 2)
    }

    @Test("Invalid marker and unexpected EOF throw expected errors")
    func invalidMarkerAndUnexpectedEOF() {
        #expect(throws: MsgpackError.invalidMarker) {
            try MsgpackCodec.decode(Data([0xc1]))
        }
        #expect(throws: MsgpackError.unexpectedEOF) {
            try MsgpackCodec.decode(Data([0xd9, 0x05, 0x61]))
        }
    }

    @Test("Partial and concatenated stream framing")
    func partialAndConcatenatedStreamFraming() throws {
        let f1 = try MsgpackRPCCodec.encode(.notification(method: "redraw", params: []))
        let f2 = try MsgpackRPCCodec.encode(.response(msgid: 42, error: .nil, result: .string("ok")))
        let f3 = try MsgpackRPCCodec.encode(.request(msgid: 7, method: "nvim_eval", params: [.string("1+1")]))

        var combined = Data()
        combined.append(f1)
        combined.append(f2)
        combined.append(f3)

        var buffer = MsgpackStreamBuffer()
        var decodedFrames: [RpcFrame] = []

        let split1 = f1.count - 2
        let split2 = f1.count + f2.count + 1

        buffer.append(Data(combined[0..<split1]))
        #expect(try buffer.drainFrames().isEmpty)

        buffer.append(Data(combined[split1..<split2]))
        let firstBatch = try buffer.drainFrames()
        for raw in firstBatch {
            decodedFrames.append(try MsgpackRPCCodec.decode(raw))
        }
        #expect(decodedFrames.count == 2)

        buffer.append(Data(combined[split2...]))
        let secondBatch = try buffer.drainFrames()
        for raw in secondBatch {
            decodedFrames.append(try MsgpackRPCCodec.decode(raw))
        }

        #expect(decodedFrames == [
            .notification(method: "redraw", params: []),
            .response(msgid: 42, error: .nil, result: .string("ok")),
            .request(msgid: 7, method: "nvim_eval", params: [.string("1+1")]),
        ])
    }

    @Test("Unsigned and negative fixint decoding")
    func unsignedFixintAndNegativeFixintDecode() throws {
        #expect(try MsgpackCodec.decode(Data([0xcc, 0xff])).intValue == 255)
        #expect(try MsgpackCodec.decode(Data([0xcd, 0x01, 0x00])).intValue == 256)
        #expect(try MsgpackCodec.decode(Data([0xce, 0x00, 0x01, 0x00, 0x00])).intValue == 65536)
        #expect(try MsgpackCodec.decode(Data([0xe0])) == .int(-32))
    }
}
