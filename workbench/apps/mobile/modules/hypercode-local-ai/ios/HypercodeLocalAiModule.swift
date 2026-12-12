import ExpoModulesCore

#if canImport(FoundationModels)
import FoundationModels
#endif

private func hypercodeJSON(_ value: [String: Any]) -> String {
  guard
    let data = try? JSONSerialization.data(withJSONObject: value),
    let text = String(data: data, encoding: .utf8)
  else {
    return "{\"available\":false,\"reason\":\"Could not encode the result.\"}"
  }
  return text
}

public class HypercodeLocalAiModule: Module {
  private var generation: Task<Void, Never>?
  private var generationId: String?

  private let instructions = """
  You are HyperCode, a concise personal assistant running entirely on the user's iPhone.
  Answer in the same language as the user. Do not claim to have used the internet,
  external tools, or private data. If you are unsure, say so. Keep answers under 400 words.
  """

  private func prompt(for input: String) -> String {
    """
    \(instructions)

    User: \(input)
    """
  }

  public func definition() -> ModuleDefinition {
    Name("HypercodeLocalAi")
    Events("onLocalAiToken", "onLocalAiDone", "onLocalAiError")

    AsyncFunction("availability") { () async -> String in
      #if canImport(FoundationModels)
      if #available(iOS 26.0, *) {
        let model = SystemLanguageModel.default
        switch model.availability {
        case .available:
          return hypercodeJSON(["available": true])
        case .unavailable(let reason):
          return hypercodeJSON(["available": false, "reason": String(describing: reason)])
        @unknown default:
          return hypercodeJSON(["available": false, "reason": "Unknown availability"])
        }
      }
      #endif
      return hypercodeJSON([
        "available": false,
        "reason": "Requires iOS 26 or later with Apple Intelligence enabled."
      ])
    }

    AsyncFunction("generate") { (input: String) async -> String in
      #if canImport(FoundationModels)
      if #available(iOS 26.0, *) {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
          return hypercodeJSON(["ok": false, "error": "Ask something first."])
        }
        let model = SystemLanguageModel.default
        guard case .available = model.availability else {
          return hypercodeJSON([
            "ok": false,
            "error": "The on-device model is not available on this device."
          ])
        }
        do {
          let session = LanguageModelSession()
          let response = try await session.respond(to: self.prompt(for: trimmed))
          return hypercodeJSON(["ok": true, "text": response.content])
        } catch {
          return hypercodeJSON(["ok": false, "error": error.localizedDescription])
        }
      }
      #endif
      return hypercodeJSON([
        "ok": false,
        "error": "On-device generation requires iOS 26 or later with Apple Intelligence."
      ])
    }

    AsyncFunction("startGeneration") { (input: String, streamId: String) -> Bool in
      Task { @MainActor [weak self] in
        guard let self else { return }
        self.generation?.cancel()
        self.generationId = streamId
        self.generation = Task { @MainActor [weak self] in
          guard let self else { return }
          defer {
            if self.generationId == streamId {
              self.generation = nil
              self.generationId = nil
            }
          }
          let finish = { (event: String, body: [String: Any]) in
            self.sendEvent(event, body.merging(["streamId": streamId]) { _, next in next })
          }
          #if canImport(FoundationModels)
          if #available(iOS 26.0, *) {
            let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty {
              finish("onLocalAiError", ["error": "Ask something first."])
              return
            }
            let model = SystemLanguageModel.default
            guard case .available = model.availability else {
              finish("onLocalAiError", [
                "error": "The on-device model is not available on this device."
              ])
              return
            }
            do {
              let session = LanguageModelSession()
              // streamResponse yields a growing snapshot, not a delta. The UI
              // replaces its text with each snapshot, so tokens never repeat.
              let stream = session.streamResponse(to: self.prompt(for: trimmed))
              for try await partial in stream {
                if Task.isCancelled { return }
                finish("onLocalAiToken", ["text": partial.content])
              }
              if !Task.isCancelled {
                finish("onLocalAiDone", [:])
              }
            } catch {
              if !Task.isCancelled {
                finish("onLocalAiError", ["error": error.localizedDescription])
              }
            }
            return
          }
          #endif
          finish("onLocalAiError", [
            "error": "On-device generation requires iOS 26 or later with Apple Intelligence."
          ])
        }
      }
      return true
    }

    AsyncFunction("cancelGeneration") { (streamId: String) -> Void in
      Task { @MainActor [weak self] in
        guard let self, self.generationId == streamId else { return }
        self.generation?.cancel()
        self.generation = nil
        self.generationId = nil
      }
    }
  }
}
