import Foundation

/// Msgpack-RPC frame types as defined by Neovim's RPC wire specification.
public enum RpcFrame: Sendable, Equatable {
    /// `[0, msgid, method, params]`
    case request(msgid: UInt64, method: String, params: [MsgpackValue])
    /// `[1, msgid, error, result]`
    case response(msgid: UInt64, error: MsgpackValue, result: MsgpackValue)
    /// `[2, method, params]`
    case notification(method: String, params: [MsgpackValue])
}

/// Encodes and decodes Msgpack-RPC request, response, and notification frames.
public enum MsgpackRPCCodec {
    public static func encode(_ frame: RpcFrame) throws -> Data {
        switch frame {
        case .request(let msgid, let method, let params):
            return try MsgpackCodec.encode(.array([
                .uint(WebNvimProtocol.rpcRequest),
                .uint(msgid),
                .string(method),
                .array(params),
            ]))
        case .response(let msgid, let error, let result):
            return try MsgpackCodec.encode(.array([
                .uint(WebNvimProtocol.rpcResponse),
                .uint(msgid),
                error,
                result,
            ]))
        case .notification(let method, let params):
            return try MsgpackCodec.encode(.array([
                .uint(WebNvimProtocol.rpcNotification),
                .string(method),
                .array(params),
            ]))
        }
    }

    public static func decode(_ data: Data) throws -> RpcFrame {
        let value = try MsgpackCodec.decode(data)
        return try decodeValue(value)
    }

    public static func decodeValue(_ value: MsgpackValue) throws -> RpcFrame {
        guard let arr = value.arrayValue, !arr.isEmpty else {
            throw MsgpackError.invalidRPCFrame("RPC frame must be a non-empty array")
        }
        guard let tag = arr[0].uintValue else {
            throw MsgpackError.invalidRPCFrame("RPC message type must be an unsigned integer")
        }

        switch tag {
        case WebNvimProtocol.rpcRequest:
            guard arr.count >= 4 else {
                throw MsgpackError.invalidRPCFrame("RPC request requires 4 elements")
            }
            guard let msgid = arr[1].uintValue else {
                throw MsgpackError.invalidRPCFrame("RPC request msgid must be an unsigned integer")
            }
            guard let method = arr[2].stringValue else {
                throw MsgpackError.invalidRPCFrame("RPC request method must be a string")
            }
            let params = arr[3].arrayValue ?? []
            return .request(msgid: msgid, method: method, params: params)

        case WebNvimProtocol.rpcResponse:
            guard arr.count >= 4 else {
                throw MsgpackError.invalidRPCFrame("RPC response requires 4 elements")
            }
            guard let msgid = arr[1].uintValue else {
                throw MsgpackError.invalidRPCFrame("RPC response msgid must be an unsigned integer")
            }
            return .response(msgid: msgid, error: arr[2], result: arr[3])

        case WebNvimProtocol.rpcNotification:
            guard arr.count >= 3 else {
                throw MsgpackError.invalidRPCFrame("RPC notification requires 3 elements")
            }
            guard let method = arr[1].stringValue else {
                throw MsgpackError.invalidRPCFrame("RPC notification method must be a string")
            }
            let params = arr[2].arrayValue ?? []
            return .notification(method: method, params: params)

        default:
            throw MsgpackError.invalidRPCFrame("Unknown RPC message type: \(tag)")
        }
    }
}
