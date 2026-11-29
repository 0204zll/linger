import AppKit
import Foundation

let args = CommandLine.arguments
let task = args[1]
let code = args[2]
let journal = URL(fileURLWithPath: args[3])

func record(_ event: String, _ info: [String: Any] = [:]) {
    var entry = info
    entry["event"] = event
    entry["ns"] = Int64(Date().timeIntervalSince1970 * 1_000_000_000)
    var data = try! JSONSerialization.data(withJSONObject: entry)
    data.append(10)
    let handle = try! FileHandle(forWritingTo: journal)
    handle.seekToEndOfFile()
    handle.write(data)
    handle.closeFile()
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let routing = task == "long-desk"
let window = NSWindow(
    contentRect: NSRect(x: 80, y: 100, width: 390, height: 170),
    styleMask: [.titled, .closable],
    backing: .buffered,
    defer: false
)
window.title = routing ? "Routing test" : "Linger test panel"
let label = NSTextField(labelWithString: "")
label.frame = NSRect(x: 15, y: 100, width: 360, height: 34)
window.contentView!.addSubview(label)

class Handler: NSObject {
    var stage = 0
    let choices = ["Amber", "Blue", "Green"]

    func expected() -> String {
        choices[(code.utf8.reduce(0) { $0 + Int($1) } + stage * 2) % choices.count]
    }

    func render() {
        if routing {
            label.stringValue = stage < 5 ? "Stage \(stage + 1). Choose \(expected())" : "Complete " + code
        } else {
            label.stringValue = "Reference: " + code
        }
    }

    @objc func tapped(_ sender: NSButton) {
        if routing {
            let ok = stage < 5 && sender.title == expected()
            record("click", ["stage": stage + 1, "choice": sender.title, "correct": ok])
            if ok {
                stage += 1
                render()
            }
        } else {
            record("confirm")
        }
    }
}

let handler = Handler()
for (index, name) in (routing ? handler.choices : ["Confirm"]).enumerated() {
    let button = NSButton(title: name, target: handler, action: #selector(Handler.tapped(_:)))
    button.frame = NSRect(x: 10 + index * 120, y: 35, width: 110, height: 32)
    window.contentView!.addSubview(button)
}
handler.render()
window.orderFrontRegardless()
record("shown", ["title": window.title, "window_id": window.windowNumber])
print(window.windowNumber)
fflush(stdout)
app.run()
