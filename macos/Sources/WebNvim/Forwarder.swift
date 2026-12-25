import Foundation
import Network

/// Copies raw TCP from 127.0.0.1 to one remote server. WebKit gives no cross-origin isolation, and so no
/// `SharedArrayBuffer`, to plain http from any other host.
final class Forwarder {
    static let port: UInt16 = 47813

    private let queue = DispatchQueue(label: "forwarder")
    private let listener: NWListener
    // Both are confined to `queue`.
    private var target: NWEndpoint?
    private var connections: [NWConnection] = []
    private var failure: NWError?

    var lastError: NWError? { queue.sync { failure } }

    private static func tcpParameters() -> NWParameters {
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        return NWParameters(tls: nil, tcp: tcp)
    }

    /// Returns when the listener is ready. Throws if the port is busy.
    init() throws {
        let parameters = Self.tcpParameters()
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: Self.port)!)
        parameters.allowLocalEndpointReuse = true // Connections of the previous launch can be in TIME_WAIT.
        listener = try NWListener(using: parameters)
        let started = DispatchSemaphore(value: 0)
        var startError: NWError?
        listener.stateUpdateHandler = { state in
            switch state {
            case .ready: started.signal()
            case let .failed(error), let .waiting(error):
                startError = error
                started.signal()
            default: break
            }
        }
        listener.newConnectionHandler = { [weak self] in self?.accept($0) }
        listener.start(queue: queue)
        let timedOut = started.wait(timeout: .now() + 5) == .timedOut
        if timedOut || startError != nil {
            listener.cancel()
            throw startError ?? NWError.posix(.ETIMEDOUT)
        }
    }

    /// Drops the open connections, so that no page talks to a server it was not loaded from.
    func forward(to target: NWEndpoint?) {
        queue.sync {
            connections.forEach { $0.cancel() }
            connections = []
            failure = nil
            self.target = target
        }
    }

    private func accept(_ local: NWConnection) {
        guard let target else { return local.cancel() }
        let remote = NWConnection(to: target, using: Self.tcpParameters())
        let close = { [weak self] in
            local.cancel()
            remote.cancel()
            self?.connections.removeAll { $0 === local || $0 === remote }
        }
        remote.stateUpdateHandler = { [weak self] state in
            switch state {
            // A refused connection is `waiting`, not `failed`.
            case let .failed(error), let .waiting(error):
                self?.failure = error
                close()
            default: break
            }
        }
        connections += [local, remote]
        local.start(queue: queue)
        remote.start(queue: queue)
        var openDirections = 2
        let finished = {
            openDirections -= 1
            if openDirections == 0 { close() }
        }
        pipe(local, remote, finished: finished, failed: close)
        pipe(remote, local, finished: finished, failed: close)
    }

    private func pipe(
        _ from: NWConnection, _ to: NWConnection, finished: @escaping () -> Void, failed: @escaping () -> Void
    ) {
        from.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, isComplete, error in
            to.send(
                content: data, contentContext: isComplete ? .finalMessage : .defaultMessage, isComplete: isComplete,
                completion: .contentProcessed { sendError in
                    if error != nil || sendError != nil { return failed() }
                    if isComplete { return finished() }
                    self.pipe(from, to, finished: finished, failed: failed)
                })
        }
    }
}
