extends SceneTree

var peer: StreamPeerTCP = null
var frames := 0
var sent := false
var identified := false
var port := int(OS.get_environment("GODOT_BRIDGE_PORT")) if OS.has_environment("GODOT_BRIDGE_PORT") else 9090
var buffer := PackedByteArray()
var finished := false

func _process(_delta) -> bool:
	if finished:
		return false
	frames += 1
	if frames > 300:
		print("GODOT_E2E FAIL timeout")
		finished = true
		quit(1)
		return true
	if peer == null:
		peer = StreamPeerTCP.new()
		var err := peer.connect_to_host("127.0.0.1", port)
		if err != OK:
			print("GODOT_E2E FAIL connect ", err)
			finished = true
			quit(1)
			return true
		return false
	peer.poll()
	if peer.get_status() != StreamPeerTCP.STATUS_CONNECTED:
		return false
	if not sent:
		var request := JSON.stringify({"id": 1, "command": "get_instance_info", "params": {}})
		if identified:
			request = JSON.stringify({"id": 2, "command": "eval", "params": {"code": "return 1 + 1"}})
		peer.put_data((request + "\n").to_utf8_buffer())
		sent = true
		return false
	var available := peer.get_available_bytes()
	if available > 0:
		var chunk: PackedByteArray = peer.get_data(available)[1]
		buffer.append_array(chunk)
		var text := buffer.get_string_from_utf8()
		if text.contains("\n"):
			var line := text.split("\n")[0]
			var parsed = JSON.parse_string(line)
			if not identified:
				if not parsed is Dictionary or int(parsed.get("pid", -1)) != OS.get_process_id() or int(parsed.get("port", -1)) != port or parsed.get("project_abs", "") != ProjectSettings.globalize_path("res://").replace("\\", "/"):
					print("GODOT_E2E FAIL instance identity")
					quit(1)
					return true
				print("GODOT_E2E identity OK port=", port)
				identified = true
				sent = false
				buffer.clear()
				return false
			if OS.get_environment("GODOT_BRIDGE_DEBUGGER") == "1" and parsed is Dictionary and parsed.get("diagnosis") == "debugger-trap":
				print("GODOT_E2E PASS debug eval refused")
				quit(0)
				return true
			if OS.get_environment("GODOT_BRIDGE_DEBUGGER") == "1" or not parsed is Dictionary or parsed.get("result", null) != 2:
				print("GODOT_E2E FAIL eval ", line)
				finished = true
				quit(1)
				return true
			print("GODOT_E2E PASS eval result=2")
			finished = true
			quit(0)
			return true
	return false
