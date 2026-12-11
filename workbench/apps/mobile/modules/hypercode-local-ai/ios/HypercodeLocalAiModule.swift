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
  public func definition() -> ModuleDefinition {
    Name("HypercodeLocalAi")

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

    AsyncFunction("generate") { (prompt: String) async -> String in
      #if canImport(FoundationModels)
      if #available(iOS 26.0, *) {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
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
          let response = try await session.respond(to: """
          You are HyperCode, a concise personal assistant running entirely on the user's iPhone.
          Answer in the same language as the user. Do not claim to have used the internet,
          external tools, or private data. If you are unsure, say so. Keep answers under 400 words.

          User: \(trimmed)
          """)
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
  }
}
