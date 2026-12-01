--!nonstrict
-- Window half of the Trebol whiteboard bridge.
--
-- A TSP program cannot reach `cx.whiteboard` (window Lua only), and `tern ctl canvas …` only drives the
-- focused block's UI (tool + drag). This plugin gives a program in a pane the structured API instead:
-- the program writes a request file `<dir>/<id>.trebol-wb.json` and runs `tern open <that path>`.
-- `tern open` from a pane reaches this window with origin `cli`, routes first; the route below claims
-- only that suffix, runs the op on the UI thread and writes `<dir>/<id>.answer.json`, then
-- `<dir>/<id>.done` so the reader never sees a half-written answer. Every other open passes through.
--
-- Request: { op = "read"|"edit"|"open"|"list", pane?, query?, edits?, how?, focus? }
-- Answer:  { ok = true, value = … } or { ok = false, error = "…" }
--
-- `read` and `edit` are synchronous native calls (their time is not Lua budget). `open` resolves later,
-- so its answer is written from the awaitable's callback.

local SUFFIX = "%.trebol%-wb%.json$"

local function answer(path, body)
	local base = string.gsub(path, SUFFIX, "")
	local ok, text = pcall(tern.json.encode, body)
	if not ok then
		text = tern.json.encode({ ok = false, error = "the answer did not encode: " .. tostring(text) })
	end
	tern.fs.write(base .. ".answer.json", text)
	tern.fs.write(base .. ".done", "1")
end

local function message(err)
	local text = tostring(err)
	-- Lua errors carry "runtime error: ", "file:line: " and a traceback; the caller wants Tern's words.
	text = string.gsub(text, "\nstack traceback:.*$", "")
	text = string.gsub(text, "^runtime error: ", "")
	text = string.gsub(text, "^[^:\n]*%.luau:%d+: ", "")
	return text
end

local function whiteboards(cx)
	local out = tern.json.array()
	for _, pane in cx.session:panes() do
		if pane.kind == "canvas" then
			table.insert(out, { pane = pane.pane, title = pane.title, tab = pane.tab, focused = pane.focused == true })
		end
	end
	return out
end

local function handle(path, cx)
	local okRead, raw = pcall(tern.fs.read, path)
	pcall(tern.fs.remove, path)
	if not okRead then
		answer(path, { ok = false, error = "request unreadable: " .. message(raw) })
		return
	end
	local okDecode, req = pcall(tern.json.decode, raw)
	if not okDecode or type(req) ~= "table" then
		answer(path, { ok = false, error = "request is not JSON" })
		return
	end
	local op = req.op
	if op == "read" then
		local ok, value = pcall(function()
			return cx.whiteboard:read(req.pane, req.query)
		end)
		answer(path, ok and { ok = true, value = value } or { ok = false, error = message(value) })
	elseif op == "edit" then
		if type(req.edits) ~= "table" then
			answer(path, { ok = false, error = "edit needs edits" })
			return
		end
		local ok, value = pcall(function()
			return cx.whiteboard:edit(req.pane, req.edits)
		end)
		answer(path, ok and { ok = true, value = value } or { ok = false, error = message(value) })
	elseif op == "list" then
		local ok, value = pcall(whiteboards, cx)
		answer(path, ok and { ok = true, value = value } or { ok = false, error = message(value) })
	elseif op == "open" then
		local ok, pending = pcall(function()
			return cx.whiteboard:open({ how = req.how, focus = req.focus })
		end)
		if not ok then
			answer(path, { ok = false, error = message(pending) })
			return
		end
		pending:next(function(pane, err)
			if err then
				answer(path, { ok = false, error = message(err) })
			else
				answer(path, { ok = true, value = { pane = pane } })
			end
		end)
	else
		answer(path, { ok = false, error = "unknown op " .. tostring(op) })
	end
end

tern.route.open(function(req, cx)
	if type(req.path) ~= "string" or not string.match(req.path, SUFFIX) then
		return nil
	end
	if req.origin ~= "cli" then
		-- A request file clicked in a terminal or dropped on the window is not a request.
		return nil
	end
	local ok, err = pcall(handle, req.path, cx)
	if not ok then
		pcall(answer, req.path, { ok = false, error = message(err) })
	end
	return { handled = true }
end)
