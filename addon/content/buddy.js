/* global Zotero, Services, Components, IOUtils, PathUtils, ChromeUtils */
/* Paper Buddy: ask an AI model about highlighted passages in Zotero. */

Zotero.PaperBuddy = {
	id: null,
	version: null,
	rootURI: null,

	PREF: "extensions.paperbuddy.",
	LOGIN_ORIGIN: "chrome://paperbuddy",
	FTL: "paper-buddy.ftl",
	HTML_NS: "http://www.w3.org/1999/xhtml",
	ANTHROPIC_URL: "https://api.anthropic.com/v1/messages",
	ANTHROPIC_VERSION: "2026-10-21",
	FALLBACK_BETA: "server-side-fallback-2026-07-01",
	FALLBACK_MODELS: ["claude-opus-5-5", "claude-opus-5", "claude-fable-5-1", "claude-sonnet-5-5"],

	// Offered in the model dropdowns. Any other model ID can still be typed in Settings.
	ANTHROPIC_MODELS: [
		{ id: "claude-fable-5-2", label: "Claude Fable 5.2" },
		{ id: "claude-opus-5-5", label: "Claude Opus 5.5" },
		{ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
		{ id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
	],

	COLORS: {
		"#ffd400": "yellow",
		"#ff6666": "red",
		"#5fb236": "green",
		"#2ea8e5": "blue",
		"#a28ae5": "purple",
		"#e56eee": "magenta",
		"#f19837": "orange",
		"#aaaaaa": "gray",
	},

	DEFAULT_SYSTEM_PROMPT: "You are a research assistant helping a scholar read an academic paper in Zotero. "
		+ "The reader has highlighted a passage and written a question or concern about it in a narrow sidebar. "
		+ "Answer that question directly, grounded in the paper's text, and say plainly when the paper doesn't settle it. "
		+ "Cite page numbers when it helps. Answer in the language the question is written in.",

	LENGTH_INSTRUCTIONS: {
		short: "Keep the answer to 2-4 sentences (under about 80 words) of plain prose: no headings, no lists, no preamble, "
			+ "no restating the question. Give the core answer only; the reader will ask a follow-up if they want more.",
		medium: "Keep the answer under about 150 words. Prefer prose; use a short list only when the answer is genuinely a list. No headings.",
		detailed: "Answer thoroughly, using short lists or headings where they help.",
	},

	// Added to every system prompt, custom ones too, because the panel can't show LaTeX
	FORMAT_INSTRUCTIONS: "Write math in plain text or Unicode, such as h = 8 or √dₖ, never as LaTeX.",

	// State
	store: { threads: {}, notes: {} },
	storePath: null,
	notifierID: null,
	paneID: null,
	prefPaneID: null,
	sections: new Map(), // section body -> refresh()
	expanded: new Map(), // thread id -> bool, user's choice in this session
	openAnswers: new Set(), // long answers the user expanded
	debounceTimers: new Map(),
	queue: Promise.resolve(),
	inFlight: new Set(),
	piModels: [], // models from the pi CLI's models.json, if there is one
	piModelsLoadedAt: 0,
	endpointModels: null, // { baseURL, ids } from the OpenAI-compatible /models endpoint
	prefObservers: [],
	confirmingRemove: null, // thread id whose Remove link was clicked once
	exportStatus: new Map(), // item id -> message after an export
	followUpDrafts: new Map(), // thread id -> follow-up typed but not sent yet
	stopped: false, // set on shutdown, so a late answer can't overwrite the next version's data

	// ---------------------------------------------------------------- lifecycle

	async startup({ id, version, rootURI }) {
		this.id = id;
		this.version = version;
		this.rootURI = rootURI;

		this.storePath = PathUtils.join(Zotero.DataDirectory.dir, "paper-buddy.json");
		try {
			await this.importFromOldName();
		}
		catch (e) {
			Zotero.logError(e);
		}
		await this.loadStore();
		try {
			await this.migrateLegacyKey();
		}
		catch (e) {
			Zotero.logError(e);
		}
		await this.loadPiModels();
		try {
			let url = "chrome://paperbuddy/content/panel.css";
			this.panelCSS = Zotero.File.getResourceAsync
				? await Zotero.File.getResourceAsync(url)
				: Zotero.File.getResource(url);
		}
		catch (e) {
			Zotero.logError(e);
		}

		try {
			Zotero.ftl?.addResourceIds?.([this.FTL]);
		}
		catch (e) {
			Zotero.logError(e);
		}

		this.prefPaneID = await Zotero.PreferencePanes.register({
			pluginID: id,
			src: rootURI + "content/prefs.xhtml",
			scripts: [rootURI + "content/prefs-pane.js"],
			label: "Paper Buddy",
			image: "chrome://paperbuddy/content/icons/buddy.svg",
		});

		this.registerSection();

		this.notifierID = Zotero.Notifier.registerObserver({
			notify: (event, type, ids, extraData) => this.onNotify(event, type, ids, extraData),
		}, ["item"], "paperBuddy");

		this._onAnnotationMenu = event => this.onAnnotationContextMenu(event);
		Zotero.Reader.registerEventListener("createAnnotationContextMenu", this._onAnnotationMenu, id);
		this._onSelectionPopup = event => this.onTextSelectionPopup(event);
		Zotero.Reader.registerEventListener("renderTextSelectionPopup", this._onSelectionPopup, id);

		// Keep the panel's model dropdown and footer in step with Settings
		for (let name of ["provider", "anthropicModel", "openaiModel", "openaiBaseURL", "color", "autoAsk"]) {
			this.prefObservers.push(Zotero.Prefs.registerObserver(this.PREF + name, () => this.refreshSoon(), true));
		}
	},

	shutdown() {
		if (this._saveTimer) {
			clearTimeout(this._saveTimer);
			this._saveTimer = null;
			this.writeStore();
		}
		this.stopped = true;
		if (this.notifierID) {
			Zotero.Notifier.unregisterObserver(this.notifierID);
			this.notifierID = null;
		}
		if (this.paneID) {
			Zotero.ItemPaneManager.unregisterSection(this.paneID);
			this.paneID = null;
		}
		if (this._onAnnotationMenu) {
			Zotero.Reader.unregisterEventListener("createAnnotationContextMenu", this._onAnnotationMenu);
		}
		if (this._onSelectionPopup) {
			Zotero.Reader.unregisterEventListener("renderTextSelectionPopup", this._onSelectionPopup);
		}
		for (let timer of this.debounceTimers.values()) {
			clearTimeout(timer);
		}
		this.debounceTimers.clear();
		for (let symbol of this.prefObservers) {
			Zotero.Prefs.unregisterObserver(symbol);
		}
		this.prefObservers = [];
		this.sections.clear();
		try {
			Zotero.ftl?.removeResourceIds?.([this.FTL]);
		}
		catch (e) {}
	},

	onMainWindowLoad(win) {
		win.MozXULElement.insertFTLIfNeeded(this.FTL);
		let doc = win.document;
		// Inline instead of <link>: Gecko caches linked chrome stylesheets until Zotero restarts,
		// so after an update the panel would keep the old styles
		doc.getElementById("pb-stylesheet")?.remove();
		let style;
		if (this.panelCSS) {
			style = doc.createElementNS(this.HTML_NS, "style");
			style.textContent = this.panelCSS;
		}
		else {
			// Couldn't read the file; a cached stylesheet beats none
			style = doc.createElementNS(this.HTML_NS, "link");
			style.rel = "stylesheet";
			style.href = "chrome://paperbuddy/content/panel.css";
		}
		style.id = "pb-stylesheet";
		doc.documentElement.appendChild(style);
	},

	onMainWindowUnload(win) {
		win.document.querySelector(`[href="${this.FTL}"]`)?.remove();
		win.document.getElementById("pb-stylesheet")?.remove();
	},

	// ---------------------------------------------------------------- prefs and keys

	getPref(name) {
		return Zotero.Prefs.get(this.PREF + name, true);
	},

	setPref(name, value) {
		Zotero.Prefs.set(this.PREF + name, value, true);
	},

	get provider() {
		return this.getPref("provider") === "openai" ? "openai" : "anthropic";
	},

	get modelName() {
		return this.provider === "openai"
			? (this.getPref("openaiModel") || "").trim()
			: (this.getPref("anthropicModel") || "claude-opus-5-5").trim();
	},

	get questionColor() {
		return (this.getPref("color") || "#e56eee").toLowerCase();
	},

	normalizeURL(url) {
		return String(url || "").trim().replace(/\/+$/, "");
	},

	get baseURL() {
		return this.normalizeURL(this.getPref("openaiBaseURL"));
	},

	hostOf(url) {
		try {
			return new URL(url).host;
		}
		catch (e) {
			return String(url || "");
		}
	},

	isLocalURL(url) {
		try {
			return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(new URL(url).hostname);
		}
		catch (e) {
			return false;
		}
	},

	// Local servers such as Ollama or llama.cpp often don't need a key
	get keyOptional() {
		return this.provider === "openai" && this.isLocalURL(this.baseURL);
	},

	// Anthropic has one key. OpenAI-compatible keys are stored per base URL, so switching
	// between endpoints (say SAIA and a local server) never sends a key to the wrong host.
	keyRealm(provider, baseURL) {
		return provider === "openai" ? "openai " + this.normalizeURL(baseURL) : provider;
	},

	async _logins(realm) {
		let all = await Services.logins.getAllLogins();
		return all.filter(l => l.origin === this.LOGIN_ORIGIN && l.httpRealm === realm);
	},

	// Zotero 11 only has the async version, Zotero 7 only the old one
	async _removeLogin(login) {
		if (Services.logins.removeLoginAsync) await Services.logins.removeLoginAsync(login);
		else Services.logins.removeLogin(login);
	},

	async getAPIKey(provider = this.provider, baseURL = this.baseURL) {
		let logins = await this._logins(this.keyRealm(provider, baseURL));
		return logins.length ? logins[0].password : "";
	},

	async setAPIKey(provider, key, baseURL = this.baseURL) {
		let realm = this.keyRealm(provider, baseURL);
		for (let login of await this._logins(realm)) {
			await this._removeLogin(login);
		}
		key = (key || "").trim();
		if (!key) return;
		let info = Components.classes["@mozilla.org/login-manager/loginInfo;1"]
			.createInstance(Components.interfaces.nsILoginInfo);
		info.init(this.LOGIN_ORIGIN, null, realm, "api-key", key, "", "");
		await Services.logins.addLoginAsync(info);
	},

	// Up to 0.7 the plugin was installed as claude-paper-buddy@zotero-plugin and kept its data under
	// "claudepaperbuddy" names. Copy the settings, API keys and conversations from there, once.
	// The old copies stay where they are.
	async importFromOldName() {
		if (this.getPref("importedOldData")) return;
		const OLD_PREF = "extensions.claudepaperbuddy.";
		for (let name of Services.prefs.getChildList(OLD_PREF)) {
			let target = this.PREF + name.slice(OLD_PREF.length);
			if (!Services.prefs.prefHasUserValue(name) || Services.prefs.prefHasUserValue(target)) continue;
			Zotero.Prefs.set(target, Zotero.Prefs.get(name, true), true);
		}
		let logins = await Services.logins.getAllLogins();
		for (let old of logins.filter(l => l.origin === "chrome://claudepaperbuddy")) {
			if ((await this._logins(old.httpRealm)).length) continue;
			let info = Components.classes["@mozilla.org/login-manager/loginInfo;1"]
				.createInstance(Components.interfaces.nsILoginInfo);
			info.init(this.LOGIN_ORIGIN, null, old.httpRealm, "api-key", old.password, "", "");
			await Services.logins.addLoginAsync(info);
		}
		let oldStore = PathUtils.join(Zotero.DataDirectory.dir, "claude-paper-buddy.json");
		if (!(await IOUtils.exists(this.storePath)) && (await IOUtils.exists(oldStore))) {
			await IOUtils.copy(oldStore, this.storePath);
		}
		this.setPref("importedOldData", true);
	},

	// Up to 0.6, there was one OpenAI-compatible key for every URL. Attach it to the current URL.
	async migrateLegacyKey() {
		let legacy = await this._logins("openai");
		let base = this.baseURL;
		if (!legacy.length || !base) return;
		if (!(await this.getAPIKey("openai", base))) {
			await this.setAPIKey("openai", legacy[0].password, base);
		}
		for (let login of legacy) {
			await this._removeLogin(login);
		}
	},

	// ---------------------------------------------------------------- model choices

	piModelsPath() {
		let custom = (this.getPref("piModelsPath") || "").trim();
		if (custom) return custom;
		let home = Services.dirsvc.get("Home", Components.interfaces.nsIFile).path;
		return PathUtils.join(home, ".pi", "agent", "models.json");
	},

	// Reads the model list of the pi CLI (pi.dev), if installed. Only model IDs, names and base
	// URLs are used. pi's API keys are never read into the plugin's settings or sent anywhere.
	async loadPiModels() {
		let models = [];
		try {
			let path = this.piModelsPath();
			if (await IOUtils.exists(path)) {
				let data = await IOUtils.readJSON(path);
				for (let [name, p] of Object.entries(data?.providers || {})) {
					if (!p || typeof p.baseUrl !== "string") continue;
					// Only chat-completions endpoints work with this plugin's OpenAI-compatible mode
					if (p.api && p.api !== "openai-completions") continue;
					for (let m of p.models || []) {
						if (!m || typeof m.id !== "string") continue;
						models.push({
							group: `pi: ${name} (${this.hostOf(p.baseUrl)})`,
							provider: "openai",
							baseURL: this.normalizeURL(p.baseUrl),
							model: m.id,
							label: m.name || m.id,
						});
					}
				}
			}
		}
		catch (e) {
			Zotero.logError(e);
		}
		this.piModelsLoadedAt = Date.now();
		let changed = JSON.stringify(models) !== JSON.stringify(this.piModels);
		this.piModels = models;
		return changed;
	},

	// Re-read pi's list now and then, so models added there show up without a restart
	reloadPiModelsSoon() {
		if (Date.now() - this.piModelsLoadedAt < 60 * 1000) return;
		this.piModelsLoadedAt = Date.now();
		this.loadPiModels().then((changed) => {
			if (changed) this.refreshSections();
		});
	},

	// Asks the configured OpenAI-compatible endpoint which models it serves
	async fetchEndpointModels() {
		let base = this.baseURL;
		if (!base) throw this.userError("Set the OpenAI-compatible URL first.");
		let key = await this.getAPIKey("openai", base);
		let xhr;
		try {
			xhr = await Zotero.HTTP.request("GET", base + "/models", {
				headers: key ? { Authorization: "Bearer " + key } : {},
				responseType: "json",
				successCodes: false,
				timeout: 20 * 1000,
			});
		}
		catch (e) {
			throw this.userError("Couldn't reach " + this.hostOf(base) + ".");
		}
		if (xhr.status < 200 || xhr.status >= 300) {
			let msg = xhr.response?.error?.message || xhr.response?.message;
			throw this.httpError(xhr, typeof msg === "string" ? msg : null);
		}
		let ids = (xhr.response?.data || []).map(m => m?.id).filter(id => typeof id === "string").sort();
		this.endpointModels = { baseURL: base, ids };
		this.refreshSections();
		return ids;
	},

	choiceValue(c) {
		return JSON.stringify([c.provider, c.provider === "openai" ? this.normalizeURL(c.baseURL) : "", c.model]);
	},

	currentChoice() {
		let provider = this.provider;
		return { provider, baseURL: provider === "openai" ? this.baseURL : "", model: this.modelName };
	},

	modelChoices() {
		let list = [];
		let seen = new Set();
		let add = (c) => {
			let value = this.choiceValue(c);
			if (seen.has(value)) return;
			seen.add(value);
			list.push(c);
		};
		for (let m of this.ANTHROPIC_MODELS) {
			add({ group: "Claude (Anthropic)", provider: "anthropic", baseURL: "", model: m.id, label: m.label });
		}
		this.piModels.forEach(add);
		if (this.endpointModels) {
			let { baseURL, ids } = this.endpointModels;
			for (let id of ids) {
				add({ group: this.hostOf(baseURL), provider: "openai", baseURL, model: id, label: id });
			}
		}
		// Whatever is set now stays selectable, even if it's in none of the lists
		let current = this.currentChoice();
		if (current.model && !seen.has(this.choiceValue(current))) {
			list.unshift({
				...current,
				group: "Current setting",
				label: current.provider === "openai" ? `${current.model} (${this.hostOf(current.baseURL)})` : current.model,
			});
		}
		return list;
	},

	applyChoice(value) {
		let provider, baseURL, model;
		try {
			[provider, baseURL, model] = JSON.parse(value);
		}
		catch (e) {
			return;
		}
		if (!model) return;
		this.setPref("provider", provider === "openai" ? "openai" : "anthropic");
		if (provider === "openai") {
			this.setPref("openaiBaseURL", baseURL);
			this.setPref("openaiModel", model);
		}
		else {
			this.setPref("anthropicModel", model);
		}
	},

	// Fills a XUL menulist with the model choices, grouped, with the current model selected
	fillModelMenu(menulist) {
		let doc = menulist.ownerDocument;
		let popup = menulist.menupopup || menulist.querySelector("menupopup");
		if (!popup) {
			popup = doc.createXULElement("menupopup");
			menulist.append(popup);
		}
		popup.replaceChildren();
		let group = null;
		for (let c of this.modelChoices()) {
			if (c.group !== group) {
				if (group !== null) popup.append(doc.createXULElement("menuseparator"));
				let caption = doc.createXULElement("menuitem");
				caption.setAttribute("label", c.group);
				caption.setAttribute("disabled", "true");
				popup.append(caption);
				group = c.group;
			}
			let item = doc.createXULElement("menuitem");
			item.setAttribute("label", c.label);
			item.setAttribute("value", this.choiceValue(c));
			popup.append(item);
		}
		menulist.value = this.choiceValue(this.currentChoice());
	},

	openPreferences() {
		Zotero.Utilities.Internal.openPreferences(this.prefPaneID);
	},

	// ---------------------------------------------------------------- store

	async loadStore() {
		try {
			if (await IOUtils.exists(this.storePath)) {
				let data = await IOUtils.readJSON(this.storePath);
				this.store = {
					threads: data.threads || {},
					notes: data.notes || {},
				};
			}
		}
		catch (e) {
			Zotero.logError(e);
		}
		// Anything that was in flight when Zotero quit didn't finish
		for (let t of Object.values(this.store.threads)) {
			if (t.status === "pending") {
				t.status = "error";
				t.error = "Interrupted. Click Retry to ask again.";
			}
		}
	},

	_saveTimer: null,
	saveStore() {
		if (this.stopped) return;
		if (this._saveTimer) clearTimeout(this._saveTimer);
		this._saveTimer = setTimeout(() => {
			this._saveTimer = null;
			this.writeStore();
		}, 300);
	},

	async writeStore() {
		try {
			await IOUtils.writeJSON(this.storePath, this.store, { tmpPath: this.storePath + ".tmp" });
		}
		catch (e) {
			Zotero.logError(e);
		}
	},

	hasAnswer(thread) {
		return !!thread && thread.messages.some(m => m.role === "assistant");
	},

	bySortIndex(a, b) {
		return (a.sortIndex || "").localeCompare(b.sortIndex || "") || a.createdAt - b.createdAt;
	},

	// The attachments an item's questions can be on: its own, or the item itself if it is one
	attachmentsForItem(item) {
		if (item?.isRegularItem()) return item.getAttachments().map(id => Zotero.Items.get(id)).filter(Boolean);
		return item?.isAttachment() ? [item] : [];
	},

	// An annotation's comment without Zotero's formatting tags
	plainComment(annotation) {
		return (annotation.annotationComment || "").replace(/<\/?(i|b|sub|sup)>/g, "");
	},

	threadID(annotation) {
		return annotation.libraryID + "/" + annotation.key;
	},

	getThread(id) {
		return this.store.threads[id] || null;
	},

	changed(thread) {
		if (thread) thread.updatedAt = Date.now();
		this.saveStore();
		this.refreshSections();
	},

	// ---------------------------------------------------------------- triggers

	isQuestion(item) {
		if (!item || !item.isAnnotation?.()) return false;
		if (!["highlight", "underline", "image"].includes(item.annotationType)) return false;
		if ((item.annotationColor || "").toLowerCase() !== this.questionColor) return false;
		return !!(item.annotationComment || "").trim();
	},

	onNotify(event, type, ids, extraData) {
		if (type !== "item") return;
		if (event === "delete") {
			let removed = false;
			for (let id of ids) {
				let data = extraData?.[id];
				if (!data || data.libraryID === undefined || !data.key) continue;
				let tid = data.libraryID + "/" + data.key;
				if (this.store.threads[tid]) {
					let thread = this.store.threads[tid];
					delete this.store.threads[tid];
					this.writeNoteSoon(thread);
					removed = true;
				}
			}
			// Redraw even without a thread, so a deleted question highlight leaves the panel
			if (removed) this.changed(null);
			else this.refreshSoon();
			return;
		}
		if (event !== "add" && event !== "modify") return;

		// New or edited question highlights show up in the panel as drafts
		let touchesAnnotations = ids.some(id => Zotero.Items.get(id)?.isAnnotation?.());
		if (touchesAnnotations) this.refreshSoon();
		if (!this.getPref("autoAsk")) return;

		for (let id of ids) {
			let item = Zotero.Items.get(id);
			if (!item || !item.isAnnotation?.()) continue;
			if (!this.isQuestion(item)) continue;
			// Came in through sync, so it was made on another computer or by someone else
			if (item.synced) continue;
			let existing = this.getThread(this.threadID(item));
			if (existing) continue; // already asked; use Ask again in the panel
			this.scheduleAsk(item.id);
		}
	},

	_refreshTimer: null,
	refreshSoon() {
		if (this._refreshTimer) clearTimeout(this._refreshTimer);
		this._refreshTimer = setTimeout(() => {
			this._refreshTimer = null;
			this.refreshSections();
		}, 400);
	},

	// Question highlights on these attachments that haven't been asked yet
	draftsForItem(item) {
		let drafts = [];
		for (let attachment of this.attachmentsForItem(item)) {
			if (!attachment.isFileAttachment?.()) continue;
			let annotations;
			try {
				annotations = attachment.getAnnotations();
			}
			catch (e) {
				continue;
			}
			for (let a of annotations) {
				if (this.isQuestion(a) && !this.getThread(this.threadID(a))) drafts.push(a);
			}
		}
		return drafts.sort((a, b) => (a.annotationSortIndex || "").localeCompare(b.annotationSortIndex || ""));
	},

	async askAll(annotations) {
		await Promise.all(annotations.map(a => this.ask(a).catch(e => Zotero.logError(e))));
	},

	// Wait until the comment stops changing before sending it
	scheduleAsk(itemID) {
		let delay = Math.max(1, Number(this.getPref("debounceSeconds")) || 6) * 1000;
		if (this.debounceTimers.has(itemID)) clearTimeout(this.debounceTimers.get(itemID));
		this.debounceTimers.set(itemID, setTimeout(() => {
			this.debounceTimers.delete(itemID);
			let item = Zotero.Items.get(itemID);
			if (!this.isQuestion(item)) return;
			if (this.getThread(this.threadID(item))) return;
			this.ask(item).catch(e => Zotero.logError(e));
		}, delay));
	},

	onAnnotationContextMenu({ reader, params, append }) {
		append({
			label: "Ask Paper Buddy",
			onCommand: () => {
				let libraryID = reader._item.libraryID;
				let items = params.ids.map(key => Zotero.Items.getByLibraryAndKey(libraryID, key))
					.filter(item => item?.isAnnotation() && this.getThread(this.threadID(item))?.status !== "pending");
				let answered = items.filter(item => this.hasAnswer(this.getThread(this.threadID(item)))).length;
				if (answered && !this.confirmReplace(answered, reader._window)) return;
				for (let item of items) this.ask(item, { fresh: true }).catch(e => Zotero.logError(e));
			},
		});
	},

	// Asking again starts a new conversation, so the old answers and follow-ups are lost
	confirmReplace(count, win) {
		return Zotero.Prompt.confirm({
			window: win,
			title: "Paper Buddy",
			text: count === 1
				? "This highlight already has an answer. Ask again and replace the whole conversation?"
				: `${count} of these highlights already have answers. Ask again and replace their conversations?`,
			button0: "Ask Again",
			button1: Zotero.Prompt.BUTTON_TITLE_CANCEL,
		}) === 0;
	},

	// "Ask about this…" box in the popup that appears when text is selected in the PDF
	onTextSelectionPopup({ reader, doc, params, append }) {
		let selection = params.annotation;
		if (!selection || !selection.text) return;

		let container = doc.createElement("div");
		// Take the popup's existing width instead of setting one, so its color buttons keep their layout
		container.setAttribute("style", "display: flex; gap: 4px; padding: 6px 0 2px; width: 100%; min-width: 0; max-width: 100%; box-sizing: border-box;");
		let input = doc.createElement("input");
		input.type = "text";
		input.size = 1;
		input.placeholder = "Ask about this…";
		input.setAttribute("aria-label", "Ask Paper Buddy about this selection");
		input.setAttribute("style", "flex: 1 1 0; width: 0; min-width: 0; height: 26px; box-sizing: border-box; padding: 0 8px; "
			+ "border: 1px solid var(--fill-quarternary, #ccc); border-radius: 5px; font: inherit; font-size: 12px; "
			+ "background: var(--material-background, #fff); color: inherit;");
		let button = doc.createElement("button");
		button.textContent = "Ask";
		button.setAttribute("style", `flex: none; height: 26px; padding: 0 10px; border: none; border-radius: 5px; cursor: pointer; `
			+ `font: inherit; font-size: 12px; font-weight: 600; color: #1b1033; background: ${this.questionColor};`);
		container.append(input, button);

		this.fixColorLabels(doc);

		// Copy the selection now; the popup's object goes away when the selection changes
		let json = JSON.parse(JSON.stringify({
			text: selection.text,
			position: selection.position,
			sortIndex: selection.sortIndex,
			pageLabel: selection.pageLabel,
		}));

		let submit = async () => {
			let question = input.value.trim();
			if (!question) return;
			input.disabled = true;
			button.disabled = true;
			try {
				let attachment = Zotero.Items.get(reader.itemID);
				let annotation = await Zotero.Annotations.saveFromJSON(attachment, {
					...json,
					key: Zotero.DataObjectUtilities.generateKey(),
					type: "highlight",
					color: this.questionColor,
					comment: question,
				});
				container.replaceChildren(doc.createTextNode("Asked. The answer appears in the Paper Buddy panel."));
				container.style.fontSize = "12px";
				await this.ask(annotation);
			}
			catch (e) {
				Zotero.logError(e);
				container.replaceChildren(doc.createTextNode("Couldn't create the highlight: " + e.message));
			}
		};
		// Keep the reader's own shortcuts from firing while typing
		for (let type of ["keydown", "keyup", "keypress"]) {
			input.addEventListener(type, (e) => {
				e.stopPropagation();
				if (type === "keydown" && e.key === "Enter") {
					e.preventDefault();
					submit();
				}
			});
		}
		input.addEventListener("pointerdown", e => e.stopPropagation());
		button.addEventListener("click", submit);
		append(container);
	},

	// Ethereal Style adds names (.color-name) to the popup's color buttons, but Zotero 10 keeps
	// that popup about 200px wide, so the names get squeezed to one letter per line. Give the
	// buttons room to show each name on one line, as a vertical list. Without names, the popup
	// keeps Zotero's own row of colors.
	fixColorLabels(doc) {
		if (doc.getElementById("pb-color-labels-v4")) return;
		for (let old of ["pb-color-labels", "pb-color-labels-v2", "pb-color-labels-v3"]) doc.getElementById(old)?.remove();
		let style = doc.createElement("style");
		style.id = "pb-color-labels-v4";
		// One color per line, like a menu, so the popup keeps roughly its normal width
		style.textContent = `
			.selection-popup:has(.color-name) { min-width: 210px !important; max-width: 240px !important; }
			.selection-popup .colors:has(.color-name) {
				display: grid !important;
				grid-template-columns: 1fr !important;
				gap: 1px !important;
			}
			.selection-popup .colors:has(.color-name) > * {
				width: 100% !important;
				min-width: 0 !important;
				max-width: none !important;
				box-sizing: border-box !important;
				height: 24px !important;
				display: inline-flex !important;
				flex-direction: row !important;
				align-items: center !important;
				justify-content: flex-start !important;
				gap: 5px !important;
				padding: 0 8px 0 4px !important;
				border-radius: 5px !important;
				font-size: 12px !important;
				overflow: visible !important;
			}
			.selection-popup .colors:has(.color-name) > :hover {
				background: var(--fill-quinary, rgba(127, 127, 127, 0.18)) !important;
			}
			.selection-popup .colors:has(.color-name) > *,
			.selection-popup .colors:has(.color-name) > * *,
			.selection-popup .colors:has(.color-name) > *::before,
			.selection-popup .colors:has(.color-name) > *::after,
			.selection-popup .colors:has(.color-name) > * *::before,
			.selection-popup .colors:has(.color-name) > * *::after {
				position: static !important;
				transform: none !important;
				writing-mode: horizontal-tb !important;
				white-space: nowrap !important;
				word-break: normal !important;
				overflow-wrap: normal !important;
				flex-shrink: 0;
			}
			.selection-popup .colors:has(.color-name) > * :not(svg):not(img):not(svg *),
			.selection-popup .colors:has(.color-name) > *::before,
			.selection-popup .colors:has(.color-name) > *::after,
			.selection-popup .colors:has(.color-name) > * :not(svg):not(svg *)::before,
			.selection-popup .colors:has(.color-name) > * :not(svg):not(svg *)::after {
				width: auto !important;
				max-width: none !important;
			}
		`;
		(doc.head || doc.documentElement).append(style);
	},

	// ---------------------------------------------------------------- asking

	async ask(annotation, { fresh = false } = {}) {
		let id = this.threadID(annotation);
		let thread = this.getThread(id);
		let comment = this.plainComment(annotation).trim();
		let text = (annotation.annotationText || "").trim();
		let attachment = annotation.parentItem;

		if (!thread || fresh) {
			thread = {
				id,
				libraryID: annotation.libraryID,
				annotationKey: annotation.key,
				attachmentKey: attachment.key,
				parentKey: attachment.parentItem ? attachment.parentItem.key : null,
				color: annotation.annotationColor,
				page: annotation.annotationPageLabel || "",
				sortIndex: annotation.annotationSortIndex || "",
				quote: text,
				kind: annotation.annotationType === "image" ? "image" : "text",
				messages: [{
					role: "user",
					content: comment || (annotation.annotationType === "image" ? "Explain this figure." : "Explain this passage."),
				}],
				createdAt: Date.now(),
			};
			this.store.threads[id] = thread;
			this.expanded.set(id, true);
		}
		await this.run(thread);
	},

	async followUp(threadID, question) {
		let thread = this.getThread(threadID);
		question = (question || "").trim();
		if (!thread || !question || thread.status === "pending") return;
		thread.messages.push({ role: "user", content: question });
		this.expanded.set(threadID, true);
		await this.run(thread);
	},

	async retry(threadID) {
		let thread = this.getThread(threadID);
		if (!thread || thread.status === "pending") return;
		// Drop a trailing assistant answer so the last user turn is asked again
		if (thread.messages.length && thread.messages[thread.messages.length - 1].role === "assistant") {
			thread.messages.pop();
		}
		await this.run(thread);
	},

	async askAgain(threadID) {
		let thread = this.getThread(threadID);
		if (!thread || thread.status === "pending") return;
		let annotation = Zotero.Items.getByLibraryAndKey(thread.libraryID, thread.annotationKey);
		if (!annotation) return;
		await this.ask(annotation, { fresh: true });
	},

	// Requests go out one at a time, which keeps rate-limited providers happy
	run(thread) {
		if (this.confirmingRemove === thread.id) this.confirmingRemove = null;
		thread.status = "pending";
		thread.error = null;
		this.changed(thread);
		let job = this.queue.then(() => this._run(thread));
		this.queue = job.catch(() => {});
		return job;
	},

	async _run(thread) {
		// The thread may have been deleted while it waited in the queue
		if (this.stopped || this.store.threads[thread.id] !== thread) return;
		try {
			let result = await this.callModelWithRetries(thread);
			let message = { role: "assistant", content: result.text, model: result.model };
			thread.messages.push(message);
			thread.status = "done";
			thread.error = null;
		}
		catch (e) {
			Zotero.logError(e);
			thread.status = "error";
			thread.error = e.userMessage || ("Something went wrong: " + e.message);
		}
		if (this.stopped) return;
		this.changed(thread);
		if (thread.status === "done") {
			this.writeNoteSoon(thread);
		}
	},

	async callModelWithRetries(thread) {
		let attempts = 0;
		while (true) {
			try {
				return await this.callModel(thread);
			}
			catch (e) {
				attempts++;
				if (!e.retryAfter || attempts >= 4) throw e;
				let seconds = Math.min(e.retryAfter, 120);
				thread.error = `${e.userMessage} Trying again in ${seconds} s.`;
				this.changed(thread);
				await Zotero.Promise.delay(seconds * 1000);
				if (this.stopped || this.store.threads[thread.id] !== thread) throw e;
				thread.error = null;
				this.changed(thread);
			}
		}
	},

	// ---------------------------------------------------------------- context

	async buildContext(thread) {
		let attachment = Zotero.Items.getByLibraryAndKey(thread.libraryID, thread.attachmentKey);
		let parent = attachment && attachment.parentItem;
		let meta = [];
		let source = parent || attachment;
		if (source) {
			let title = source.getField("title");
			if (title) meta.push("Title: " + title);
			if (parent) {
				let creators = parent.getCreators().map(c => [c.firstName, c.lastName].filter(Boolean).join(" ")).filter(Boolean);
				if (creators.length) meta.push("Authors: " + creators.join(", "));
				let date = parent.getField("date");
				if (date) meta.push("Date: " + date);
				let pub = parent.getField("publicationTitle");
				if (pub) meta.push("Published in: " + pub);
				let doi = parent.getField("DOI");
				if (doi) meta.push("DOI: " + doi);
				let abstract = parent.getField("abstractNote");
				if (abstract && !this.getPref("fullText")) meta.push("Abstract: " + abstract);
			}
		}

		let paperText = "";
		let note = "";
		if (attachment && this.getPref("fullText")) {
			try {
				paperText = (await attachment.attachmentText) || "";
			}
			catch (e) {
				Zotero.logError(e);
			}
			if (attachment.isPDFAttachment()) paperText = this.markPages(paperText, thread);
			if (!paperText) {
				note = "(The full text of this paper isn't indexed in Zotero, so only the highlighted passage is available.)";
			}
		}

		let max = Number(this.getPref("maxContextChars")) || 0;
		if (!max) max = this.provider === "anthropic" ? 1500000 : 48000;
		if (paperText.length > max) {
			let excerpt = this.excerptAround(paperText, thread.quote, this.pageMarker(thread), max);
			paperText = excerpt.text;
			note = excerpt.found
				? "(The paper is long, so this is an excerpt around the highlighted passage, not the whole text.)"
				: "(The paper is long, so this is only its beginning. The highlighted passage may not be in it.)";
		}

		let parts = [];
		if (meta.length) parts.push("<paper_metadata>\n" + meta.join("\n") + "\n</paper_metadata>");
		if (paperText) parts.push("<paper_text>\n" + paperText + "\n</paper_text>");
		if (note) parts.push(note);
		return parts.join("\n\n") || "(No paper text available.)";
	},

	// How far the paper's own page numbers are from the PDF's, for example 6000 in a journal article
	pageOffset(thread) {
		let index = parseInt(thread.sortIndex, 10); // starts with the page index, such as "00003|..."
		return /^\d+$/.test(thread.page || "") && Number.isFinite(index) ? Number(thread.page) - (index + 1) : 0;
	},

	pageMarker(thread, index = parseInt(thread.sortIndex, 10)) {
		let number = index + 1 + this.pageOffset(thread);
		return number > 0 ? `[Page ${number}]` : `[PDF page ${index + 1}]`;
	},

	// Zotero separates pages with form feeds. Label them, so the model can cite page numbers.
	markPages(text, thread) {
		if (!text.includes("\f")) return text;
		return text.split("\f").map((page, i) => this.pageMarker(thread, i) + "\n" + page.trim()).join("\n\n");
	},

	// Centered on the quote or, for figures and quotes that aren't found, on the page they're on
	excerptAround(text, quote, pageMarker, max) {
		let probe = (quote || "").replace(/\s+/g, " ").trim().slice(0, 60);
		let flat = text.replace(/\s+/g, " ");
		let pos = probe ? flat.indexOf(probe) : -1;
		if (pos < 0) pos = flat.indexOf(pageMarker);
		if (pos < 0) return { text: flat.slice(0, max) + "…", found: false };
		let start = Math.max(0, Math.min(pos - Math.floor(max / 2), flat.length - max));
		let excerpt = (start > 0 ? "…" : "") + flat.slice(start, start + max) + (start + max < flat.length ? "…" : "");
		return { text: excerpt, found: true };
	},

	questionBlock(thread) {
		let page = thread.page ? ` (page ${thread.page})` : "";
		if (thread.kind === "image") {
			return `The attached image is a region of the paper I selected${page}, such as a figure or table.\n\n`
				+ `My question: ${thread.messages[0].content}`;
		}
		return `I highlighted this passage${page}:\n<highlight>\n${thread.quote || "(no text)"}\n</highlight>\n\n`
			+ `My question: ${thread.messages[0].content}`;
	},

	// ---------------------------------------------------------------- providers

	async callModel(thread) {
		let provider = this.provider;
		let key = await this.getAPIKey(provider);
		if (!key && !this.keyOptional) {
			throw this.userError(provider === "openai"
				? `Add your API key for ${this.hostOf(this.baseURL) || "this URL"} in Zotero › Settings › Paper Buddy first.`
				: "Add your API key in Zotero › Settings › Paper Buddy first.");
		}
		let model = this.modelName;
		if (!model) {
			throw this.userError("Set a model name in Zotero › Settings › Paper Buddy first.");
		}
		let context = await this.buildContext(thread);
		let system = (this.getPref("systemPrompt") || "").trim() || this.DEFAULT_SYSTEM_PROMPT;
		let length = this.LENGTH_INSTRUCTIONS[this.getPref("answerLength")] || this.LENGTH_INSTRUCTIONS.short;
		system += "\n\n" + length + "\n\n" + this.FORMAT_INSTRUCTIONS;
		let rest = thread.messages.slice(1).map(m => ({ role: m.role, content: m.content }));
		let image = thread.kind === "image" ? await this.annotationImage(thread) : null;

		if (provider === "anthropic") {
			let content = [{ type: "text", text: context, cache_control: { type: "ephemeral" } }];
			if (image) {
				content.push({ type: "image", source: { type: "base64", media_type: "image/png", data: image } });
			}
			content.push({ type: "text", text: this.questionBlock(thread) });
			let messages = [{ role: "user", content }, ...rest];
			return this.callAnthropic({ key, model, system, messages });
		}

		let first = context + "\n\n" + this.questionBlock(thread);
		let messages = [
			{ role: "system", content: system },
			{
				role: "user",
				content: image
					? [
						{ type: "text", text: first },
						{ type: "image_url", image_url: { url: "data:image/png;base64," + image } },
					]
					: first,
			},
			...rest,
		];
		return this.callOpenAI({ key, model, messages });
	},

	// Base64 PNG of an image annotation, from Zotero's annotation image cache
	async annotationImage(thread) {
		let annotation = Zotero.Items.getByLibraryAndKey(thread.libraryID, thread.annotationKey);
		if (!annotation) throw this.userError("This figure annotation no longer exists.");
		let path = Zotero.Annotations.getCacheImagePath(annotation);
		if (!(await IOUtils.exists(path))) {
			try {
				await Zotero.PDFWorker.renderAttachmentAnnotations(annotation.parentItemID);
			}
			catch (e) {
				Zotero.logError(e);
			}
		}
		if (!(await IOUtils.exists(path))) {
			throw this.userError("Couldn't get the image of this figure. Open the PDF once and try again.");
		}
		let bytes = await IOUtils.read(path);
		let binary = "";
		for (let i = 0; i < bytes.length; i += 0x8000) {
			binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
		}
		return Zotero.getMainWindow().btoa(binary);
	},

	imageURL(thread) {
		try {
			let path = Zotero.Annotations.getCacheImagePath({ libraryID: thread.libraryID, key: thread.annotationKey });
			return PathUtils.toFileURI(path);
		}
		catch (e) {
			return null;
		}
	},

	async testConnection() {
		let provider = this.provider;
		let key = await this.getAPIKey(provider);
		if (!key && !this.keyOptional) throw this.userError("Save a key first.");
		let model = this.modelName;
		if (!model) throw this.userError("Set a model name first.");
		let messages = [{ role: "user", content: "Reply with the single word OK." }];
		if (provider === "anthropic") {
			await this.callAnthropic({ key, model, system: "You are a connection test.", messages });
		}
		else {
			await this.callOpenAI({ key, model, messages });
		}
		return `It works: ${model} answered.`;
	},

	async callAnthropic({ key, model, system, messages }, useFallbacks = true) {
		let body = {
			model,
			max_tokens: 16000,
			system: [{ type: "text", text: system }],
			messages,
		};
		let effort = this.getPref("effort");
		if (effort && effort !== "default") {
			body.output_config = { effort };
		}
		let headers = {
			"Content-Type": "application/json",
			"x-api-key": key,
			"anthropic-version": this.ANTHROPIC_VERSION,
			"anthropic-dangerous-direct-browser-access": "true",
		};
		let fallbacks = useFallbacks && this.FALLBACK_MODELS.includes(model);
		if (fallbacks) {
			body.fallbacks = "default";
			headers["anthropic-beta"] = this.FALLBACK_BETA;
		}

		let xhr = await this.post(this.ANTHROPIC_URL, headers, body);
		let data = xhr.response;
		if (xhr.status === 400 && fallbacks && /fallback/i.test(JSON.stringify(data || ""))) {
			return this.callAnthropic({ key, model, system, messages }, false);
		}
		if (xhr.status < 200 || xhr.status >= 300) {
			throw this.httpError(xhr, data?.error?.message);
		}
		if (data.stop_reason === "refusal") {
			throw this.userError("Claude declined to answer this question.");
		}
		let text = (data.content || [])
			.filter(b => b.type === "text")
			.map(b => b.text)
			.join("\n\n")
			.trim();
		if (data.stop_reason === "max_tokens") {
			text += "\n\n_(The answer was cut off because it hit the length limit.)_";
		}
		if (!text) throw this.userError("Claude returned an empty answer. Try again.");
		return {
			text,
			model: data.model || model,
		};
	},

	async callOpenAI({ key, model, messages }) {
		let base = this.baseURL;
		if (!base) throw this.userError("Set the base URL in Zotero › Settings › Paper Buddy first.");
		let headers = { "Content-Type": "application/json" };
		if (key) headers.Authorization = "Bearer " + key;
		let xhr = await this.post(base + "/chat/completions", headers, { model, messages });
		let data = xhr.response;
		if (xhr.status < 200 || xhr.status >= 300) {
			let msg = data?.error?.message || data?.message || data?.detail;
			throw this.httpError(xhr, typeof msg === "string" ? msg : null);
		}
		let text = data?.choices?.[0]?.message?.content || "";
		text = text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
		if (!text) throw this.userError("The model returned an empty answer. Try again.");
		return { text, model: data?.model || model };
	},

	async post(url, headers, body) {
		try {
			return await Zotero.HTTP.request("POST", url, {
				headers,
				body: JSON.stringify(body),
				responseType: "json",
				successCodes: false,
				timeout: 10 * 60 * 1000,
				logBodyLength: 0,
			});
		}
		catch (e) {
			if (e instanceof Zotero.HTTP.TimeoutException) {
				throw this.userError("The request timed out. Try again.");
			}
			let err = this.userError("Couldn't reach the API. Check your internet connection.");
			err.retryAfter = 20;
			throw err;
		}
	},

	userError(message) {
		let e = new Error(message);
		e.userMessage = message;
		return e;
	},

	httpError(xhr, apiMessage) {
		let status = xhr.status;
		let message;
		if (status === 401 || status === 403) {
			message = "The API key was rejected. Check it in Zotero › Settings › Paper Buddy.";
		}
		else if (status === 429) {
			message = "Rate limit reached.";
		}
		else if (status === 529 || status >= 500) {
			message = "The API is busy or having trouble.";
		}
		else {
			message = `The API returned an error (${status})` + (apiMessage ? `: ${apiMessage}` : ".");
		}
		let e = this.userError(message);
		if (status === 429 || status >= 500) {
			let header = xhr.getResponseHeader?.("retry-after");
			let seconds = parseInt(header, 10);
			e.retryAfter = Number.isFinite(seconds) && seconds > 0 ? seconds : (status === 429 ? 30 : 15);
		}
		return e;
	},

	// ---------------------------------------------------------------- markdown

	// Name shown above an answer: "Claude" for Claude models, otherwise the model's own name
	answererName(model) {
		let name = String(model || "").split("/").pop().trim();
		if (!name) return this.provider === "anthropic" ? "Claude" : "Model";
		return /claude/i.test(name) ? "Claude" : name;
	},

	escapeHTML(s) {
		return String(s)
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;");
	},

	inlineMD(s) {
		s = this.escapeHTML(s);
		s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
		s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
		s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?=[^*\w]|$)/g, "$1<em>$2</em>");
		s = s.replace(/(^|[^_\w])_([^_\n]+)_(?=[^_\w]|$)/g, "$1<em>$2</em>");
		s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');
		return s;
	},

	markdownToHTML(md) {
		let lines = String(md || "").replace(/\r\n/g, "\n").split("\n");
		let out = [];
		let para = [];
		let list = null;
		let code = null;
		let flushPara = () => {
			if (para.length) out.push("<p>" + para.map(l => this.inlineMD(l)).join("<br/>") + "</p>");
			para = [];
		};
		let flushList = () => {
			let start = list?.start > 1 ? ` start="${list.start}"` : "";
			if (list) out.push(`<${list.type}${start}>` + list.items.map(i => "<li>" + this.inlineMD(i) + "</li>").join("") + `</${list.type}>`);
			list = null;
		};
		for (let line of lines) {
			if (code) {
				if (/^\s*```/.test(line)) {
					out.push("<pre><code>" + this.escapeHTML(code.join("\n")) + "</code></pre>");
					code = null;
				}
				else {
					code.push(line);
				}
				continue;
			}
			if (/^\s*```/.test(line)) {
				flushPara();
				flushList();
				code = [];
				continue;
			}
			let m;
			if ((m = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/))) {
				flushPara();
				flushList();
				let level = Math.min(6, m[1].length + 2);
				out.push(`<h${level}>${this.inlineMD(m[2])}</h${level}>`);
			}
			else if ((m = line.match(/^\s*[-*+]\s+(.*)$/))) {
				flushPara();
				if (!list || list.type !== "ul") {
					flushList();
					list = { type: "ul", items: [] };
				}
				list.items.push(m[1]);
			}
			else if ((m = line.match(/^\s*(\d+)[.)]\s+(.*)$/))) {
				flushPara();
				if (!list || list.type !== "ol") {
					flushList();
					list = { type: "ol", start: Number(m[1]), items: [] };
				}
				list.items.push(m[2]);
			}
			else if ((m = line.match(/^\s*>\s?(.*)$/))) {
				flushPara();
				flushList();
				out.push("<blockquote><p>" + this.inlineMD(m[1]) + "</p></blockquote>");
			}
			else if (!line.trim()) {
				flushPara();
				flushList();
			}
			else {
				flushList();
				para.push(line);
			}
		}
		if (code) out.push("<pre><code>" + this.escapeHTML(code.join("\n")) + "</code></pre>");
		flushPara();
		flushList();
		return out.join("\n");
	},

	// ---------------------------------------------------------------- note

	_noteTimers: new Map(),
	writeNoteSoon(thread) {
		if (!this.getPref("writeNote") || !thread.parentKey) return;
		let key = thread.libraryID + "/" + thread.parentKey;
		if (this._noteTimers.has(key)) clearTimeout(this._noteTimers.get(key));
		this._noteTimers.set(key, setTimeout(() => {
			this._noteTimers.delete(key);
			this.writeNote(thread.libraryID, thread.parentKey).catch(e => Zotero.logError(e));
		}, 500));
	},

	openPDFURI(thread, attachmentKey) {
		let lib = Zotero.Libraries.get(thread.libraryID);
		let prefix = lib && lib.libraryType === "group" ? `groups/${lib.groupID}` : "library";
		let page = thread.page ? `page=${encodeURIComponent(thread.page)}&` : "";
		return `zotero://open-pdf/${prefix}/items/${attachmentKey}?${page}annotation=${thread.annotationKey}`;
	},

	async writeNote(libraryID, parentKey) {
		let parent = Zotero.Items.getByLibraryAndKey(libraryID, parentKey);
		if (!parent || !parent.isRegularItem()) return;
		let threads = Object.values(this.store.threads)
			.filter(t => t.libraryID === libraryID && t.parentKey === parentKey && this.hasAnswer(t))
			.sort(this.bySortIndex);

		let storeKey = libraryID + "/" + parentKey;
		let noteKey = this.store.notes[storeKey];
		let note = noteKey ? Zotero.Items.getByLibraryAndKey(libraryID, noteKey) : null;
		if (note && (note.deleted || note.parentKey !== parentKey)) note = null;

		if (!threads.length) {
			if (note) {
				note.setNote(this.noteHTML([], parent));
				await note.saveTx();
			}
			return;
		}

		let html = this.noteHTML(threads, parent);
		if (!note) {
			note = new Zotero.Item("note");
			note.libraryID = libraryID;
			note.parentKey = parentKey;
		}
		note.setNote(html);
		await note.saveTx();
		this.store.notes[storeKey] = note.key;
		this.saveStore();
	},

	noteHTML(threads, parent) {
		let parts = ["<h1>Paper Buddy Q&amp;A</h1>"];
		parts.push("<p><em>Written by Paper Buddy. It is rewritten whenever an answer changes, so edits here will be lost.</em></p>");
		for (let t of threads) {
			parts.push(`<h2>${t.page ? "Page " + this.escapeHTML(t.page) : "Highlight"}</h2>`);
			if (t.kind === "image") parts.push("<p><em>(Question about a figure or table)</em></p>");
			else if (t.quote) parts.push(`<blockquote><p>${this.escapeHTML(t.quote)}</p></blockquote>`);
			parts.push(`<p><a href="${this.escapeHTML(this.openPDFURI(t, t.attachmentKey))}">Show in PDF</a></p>`);
			for (let m of t.messages) {
				if (m.role === "user") {
					parts.push(`<p><strong>You:</strong> ${this.escapeHTML(m.content)}</p>`);
				}
				else {
					parts.push(`<p><strong>${this.escapeHTML(this.answererName(m.model))}:</strong></p>`);
					parts.push(this.markdownToHTML(m.content));
				}
			}
			parts.push("<hr/>");
		}
		return '<div data-schema-version="9">' + parts.join("\n") + "</div>";
	},

	// ---------------------------------------------------------------- panel

	registerSection() {
		let icon = "chrome://paperbuddy/content/icons/buddy.svg";
		this.paneID = Zotero.ItemPaneManager.registerSection({
			paneID: "claude-qa",
			pluginID: this.id,
			header: { l10nID: "pb-section-header", icon },
			sidenav: { l10nID: "pb-section-sidenav", icon },
			sectionButtons: [
				{
					type: "pb-settings",
					icon: "chrome://paperbuddy/content/icons/settings.svg",
					l10nID: "pb-section-settings",
					onClick: () => this.openPreferences(),
				},
			],
			onInit: ({ body, refresh }) => {
				this.sections.set(body, refresh);
			},
			onDestroy: ({ body }) => {
				this.sections.delete(body);
			},
			onItemChange: ({ item, setEnabled }) => {
				let ok = !!item && (item.isRegularItem() || item.isPDFAttachment?.() || item.isFileAttachment?.());
				setEnabled(ok);
				return true;
			},
			onRender: ({ body, item, setSectionSummary }) => {
				try {
					this.render(body, item, setSectionSummary);
				}
				catch (e) {
					Zotero.logError(e);
				}
			},
		});
	},

	refreshSections() {
		for (let refresh of this.sections.values()) {
			try {
				refresh();
			}
			catch (e) {
				Zotero.logError(e);
			}
		}
	},

	threadsForItem(item) {
		let keys = new Set(this.attachmentsForItem(item).map(a => a.key));
		if (!keys.size) return [];
		return Object.values(this.store.threads)
			.filter(t => t.libraryID === item.libraryID && keys.has(t.attachmentKey))
			.sort(this.bySortIndex);
	},

	isExpanded(thread, newestID) {
		if (this.expanded.has(thread.id)) return this.expanded.get(thread.id);
		return thread.status !== "done" || thread.id === newestID;
	},

	render(body, item, setSectionSummary) {
		let doc = body.ownerDocument;
		let h = (tag, attrs = {}, ...children) => {
			let el = doc.createElementNS(this.HTML_NS, tag);
			for (let [k, v] of Object.entries(attrs)) {
				if (v === null || v === undefined || v === false) continue;
				if (k === "class") el.className = v;
				else if (k === "style") el.setAttribute("style", v);
				else if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
				else el.setAttribute(k, v === true ? "" : v);
			}
			for (let c of children.flat()) {
				if (c === null || c === undefined || c === false) continue;
				el.append(typeof c === "string" ? doc.createTextNode(c) : c);
			}
			return el;
		};
		// A link that runs an action instead of navigating
		h.link = (text, action, attrs = {}) => h("a", {
			href: "#",
			class: "pb-link",
			...attrs,
			onclick: (e) => {
				e.preventDefault();
				action();
			},
		}, text);

		let threads = this.threadsForItem(item);
		let drafts = this.draftsForItem(item);
		let answered = threads.filter(t => t.status === "done").length;
		let asking = threads.filter(t => t.status === "pending").length;
		let failed = threads.filter(t => t.status === "error").length;
		let summary = [
			drafts.length ? `${drafts.length} ready` : null,
			answered ? `${answered} answered` : null,
			asking ? `${asking} asking` : null,
			failed ? `${failed} failed` : null,
		].filter(Boolean).join(" · ");
		setSectionSummary?.(summary);

		let color = this.questionColor;
		let colorName = this.COLORS[color] || "your question color";
		let root = h("div", { class: "pb-root" });

		if (drafts.length) {
			root.append(h("div", { class: "pb-ready-bar" },
				h("span", { class: "pb-ready-text" },
					drafts.length === 1 ? "1 question ready" : `${drafts.length} questions ready`),
				h("button", {
					class: "pb-ask",
					style: `background: ${color}`,
					onclick: () => this.askAll(drafts),
				}, drafts.length === 1 ? "Ask" : "Ask all")));
		}

		if (!threads.length && !drafts.length) {
			root.append(h("div", { class: "pb-empty" },
				h("span", { class: "pb-swatch", style: `background: ${color}40; border-bottom-color: ${color}` }),
				h("div", { class: "pb-empty-title" }, "No questions on this paper yet"),
				h("div", { class: "pb-empty-text" },
					`Highlight a passage in ${colorName} and write your question in the comment. It shows up here, ready to ask.`)
			));
		}
		else {
			let newest = threads.length
				? threads.reduce((a, b) => ((b.updatedAt || 0) > (a.updatedAt || 0) ? b : a))
				: null;
			let entries = [
				...drafts.map(a => ({ sort: a.annotationSortIndex || "", draft: a })),
				...threads.map(t => ({ sort: t.sortIndex || "", thread: t })),
			].sort((a, b) => a.sort.localeCompare(b.sort));
			let list = h("div", { class: "pb-list" });
			for (let e of entries) {
				list.append(e.draft
					? this.renderDraft(h, e.draft)
					: this.renderThread(h, doc, e.thread, this.isExpanded(e.thread, newest.id)));
			}
			root.append(list);
		}

		let ColorName = colorName[0].toUpperCase() + colorName.slice(1);
		root.append(h("div", { class: "pb-footer" },
			h("span", { class: "pb-dot", style: `background: ${color}` }),
			h("span", {}, this.getPref("autoAsk")
				? `${ColorName} highlights with a comment are asked automatically`
				: `${ColorName} highlights with a comment appear here, ready to ask`)
		));

		this.reloadPiModelsSoon();
		let menulist = doc.createXULElement("menulist");
		menulist.className = "pb-model-menu";
		menulist.setAttribute("sizetopopup", "none");
		menulist.setAttribute("aria-label", "Model");
		this.fillModelMenu(menulist);
		menulist.addEventListener("command", () => this.applyChoice(menulist.value));
		root.append(h("div", { class: "pb-model-row" },
			h("span", { class: "pb-model-label" }, "Model"),
			menulist));

		if (this.answeredPDF(item)) {
			let status = this.exportStatus.get(item.id);
			root.append(h("div", { class: "pb-export-row" },
				h.link("Export PDF with answers…", () => this.exportPDF(item, doc.defaultView), {
					title: "Save a copy of the PDF with your annotations, and each question and its answers in a column next to the page.",
				}),
				status ? h("span", { class: "pb-export-status" }, status.text) : null,
				status?.path ? h.link("Show file", () => Zotero.File.reveal(status.path)) : null));
		}

		// Redrawing replaces the follow-up box, so put the cursor back if someone is typing in it
		let typing = body.contains(doc.activeElement) ? doc.activeElement : null;
		let typingIn = typing?.dataset.pbThread;
		let selection = typingIn ? [typing.selectionStart, typing.selectionEnd] : null;
		body.replaceChildren(root);
		if (typingIn) {
			let input = [...root.querySelectorAll(".pb-input")].find(el => el.dataset.pbThread === typingIn);
			input?.focus();
			input?.setSelectionRange(...selection);
		}
		// Select again now that the menulist is in the document and fully set up
		menulist.value = this.choiceValue(this.currentChoice());
	},

	renderDraft(h, a) {
		let color = a.annotationColor || this.questionColor;
		let card = h("div", { class: "pb-card pb-draft" });
		card.append(h("div", { class: "pb-head" },
			h("span", { class: "pb-dot", style: `background: ${color}` }),
			h("span", { class: "pb-page" }, a.annotationPageLabel ? `Page ${a.annotationPageLabel}` : "Highlight"),
			h("span", { class: "pb-spacer" }),
			h("span", { class: "pb-status" }, "Not asked yet")));
		if (a.annotationType === "image") {
			let src = this.imageURL({ libraryID: a.libraryID, annotationKey: a.key });
			if (src) card.append(h("img", { class: "pb-figure", src, alt: "Selected figure" }));
		}
		else if (a.annotationText) {
			card.append(h("div", { class: "pb-quote", style: `border-left-color: ${color}` }, a.annotationText));
		}
		card.append(h("div", { class: "pb-msg pb-user" },
			h("span", { class: "pb-who" }, "You "), this.plainComment(a).trim()));
		card.append(h("div", { class: "pb-actions" },
			h("button", {
				class: "pb-ask",
				style: `background: ${this.questionColor}`,
				onclick: () => this.ask(a).catch(e => Zotero.logError(e)),
			}, "Ask")));
		return card;
	},

	renderThread(h, doc, t, expanded) {
		let firstQuestion = t.messages[0]?.content || "";
		let dot = h("span", { class: "pb-dot", style: `background: ${t.color || this.questionColor}` });
		let pageLabel = t.page ? `Page ${t.page}` : "Highlight";

		if (!expanded) {
			let status = t.status === "pending" ? "Asking…" : t.status === "error" ? "Failed" : "";
			return h("button", {
				class: "pb-card pb-collapsed",
				title: firstQuestion,
				onclick: () => {
					this.expanded.set(t.id, true);
					this.refreshSections();
				},
			},
			dot,
			h("span", { class: "pb-page" }, pageLabel),
			h("span", { class: "pb-oneline" }, firstQuestion),
			status ? h("span", { class: "pb-status" }, status) : null,
			h("span", { class: "pb-chevron", "aria-hidden": "true" }, "›"));
		}

		let card = h("div", { class: "pb-card" + (t.status === "pending" ? " pb-active" : "") });
		card.append(h("div", { class: "pb-head" },
			dot,
			h("span", { class: "pb-page" }, pageLabel),
			h("span", { class: "pb-spacer" }),
			h.link("Show in PDF", () => this.showInPDF(t)),
			h("button", {
				class: "pb-icon-button",
				title: "Collapse",
				"aria-label": "Collapse",
				onclick: () => {
					this.expanded.set(t.id, false);
					this.refreshSections();
				},
			}, "–")
		));

		if (t.kind === "image") {
			let src = this.imageURL(t);
			if (src) card.append(h("img", { class: "pb-figure", src, alt: "Selected figure" }));
		}
		else if (t.quote) {
			card.append(h("div", { class: "pb-quote", style: `border-left-color: ${t.color || this.questionColor}` }, t.quote));
		}

		t.messages.forEach((m, i) => {
			if (m.role === "user") {
				card.append(h("div", { class: "pb-msg pb-user" + (i > 0 ? " pb-followup" : "") },
					h("span", { class: "pb-who" }, "You "), m.content));
			}
			else {
				let answer = h("div", { class: "pb-msg pb-answer" });
				answer.append(h("span", { class: "pb-who pb-answerer" }, this.answererName(m.model) + " "));
				let md = this.htmlFragment(doc, this.markdownToHTML(m.content));
				answer.append(md);
				// Long answers start clamped, with a toggle
				if (m.content.length > 600) {
					let key = t.id + "#" + i;
					let open = this.openAnswers.has(key);
					if (!open) answer.classList.add("pb-clamped");
					card.append(answer);
					card.append(h.link(open ? "Show less" : "Show more", () => {
						if (open) this.openAnswers.delete(key);
						else this.openAnswers.add(key);
						this.refreshSections();
					}, { class: "pb-link pb-more" }));
					return;
				}
				card.append(answer);
			}
		});

		if (t.status === "pending") {
			card.append(h("div", { class: "pb-pending" },
				h("span", { class: "pb-spinner", style: `border-top-color: ${this.questionColor}` }),
				t.error ? t.error : "Asking…"));
			return card;
		}

		let deleteLink = h.link("Delete", () => {
			this.confirmingRemove = t.id;
			this.refreshSections();
		});
		if (t.status === "error") {
			card.append(h("div", { class: "pb-error" }, t.error || "Something went wrong."));
			card.append(h("div", { class: "pb-actions" },
				h("button", { class: "pb-button", onclick: () => this.retry(t.id) }, "Retry"),
				/API key|model name|base URL/.test(t.error || "")
					? h("button", { class: "pb-button", onclick: () => this.openPreferences() }, "Open settings")
					: null,
				deleteLink));
		}
		else if (t.status === "done") {
			let input = h("input", {
				class: "pb-input",
				type: "text",
				placeholder: "Ask a follow-up…",
				"aria-label": "Follow-up question",
				"data-pb-thread": t.id,
				oninput: () => this.followUpDrafts.set(t.id, input.value),
			});
			input.value = this.followUpDrafts.get(t.id) || "";
			let send = () => {
				let v = input.value;
				if (!v.trim()) return;
				input.value = "";
				this.followUpDrafts.delete(t.id);
				this.followUp(t.id, v).catch(e => Zotero.logError(e));
			};
			input.addEventListener("keydown", (e) => {
				if (e.key === "Enter" && !e.shiftKey) {
					e.preventDefault();
					send();
				}
			});
			card.append(h("div", { class: "pb-compose" },
				input,
				h("button", {
					class: "pb-send",
					style: `background: ${this.questionColor}`,
					title: "Send",
					"aria-label": "Send follow-up",
					onclick: send,
				}, "↑")));
			let last = [...t.messages].reverse().find(m => m.role === "assistant");
			card.append(h("div", { class: "pb-actions pb-small" },
				h.link("Ask again", () => this.askAgain(t.id)),
				last ? h.link("Copy answer", () => Zotero.Utilities.Internal.copyTextToClipboard(last.content)) : null,
				deleteLink));
		}
		if (this.confirmingRemove === t.id) {
			card.append(h("div", { class: "pb-confirm" },
				h("span", {}, this.hasAnswer(t)
					? "Delete this question, its answers and the highlight in the PDF?"
					: "Delete this question and the highlight in the PDF?"),
				h("span", { class: "pb-confirm-buttons" },
					h("button", {
						class: "pb-button pb-danger",
						onclick: () => {
							this.confirmingRemove = null;
							this.removeThread(t.id).catch(e => Zotero.logError(e));
						},
					}, "Delete"),
					h("button", {
						class: "pb-button",
						onclick: () => {
							this.confirmingRemove = null;
							this.refreshSections();
						},
					}, "Cancel"))));
		}
		return card;
	},

	htmlFragment(doc, html) {
		let parsed = new doc.defaultView.DOMParser().parseFromString(`<div>${html}</div>`, "text/html");
		let wrapper = doc.importNode(parsed.body.firstChild, true);
		wrapper.className = "pb-md";
		// Open links in the system browser instead of inside Zotero
		for (let a of wrapper.querySelectorAll("a")) {
			let href = a.getAttribute("href");
			a.addEventListener("click", (e) => {
				e.preventDefault();
				if (href) Zotero.launchURL(href);
			});
		}
		return wrapper;
	},

	// Deletes the thread and the highlight it was asked from. Without the highlight going too,
	// a commented question highlight would just come back as "Not asked yet". The highlight goes
	// first, so the panel never redraws while it exists without its thread.
	async removeThread(threadID) {
		let thread = this.getThread(threadID);
		if (!thread) return;
		let annotation = Zotero.Items.getByLibraryAndKey(thread.libraryID, thread.annotationKey);
		if (annotation && annotation.isAnnotation?.()) {
			try {
				await annotation.eraseTx();
			}
			catch (e) {
				// For example a read-only group library. The highlight stays, and shows up as not asked yet.
				Zotero.logError(e);
			}
		}
		// Erasing usually drops the thread already, through the delete notifier
		delete this.store.threads[threadID];
		this.expanded.delete(threadID);
		this.followUpDrafts.delete(threadID);
		this.changed(null);
		this.writeNoteSoon(thread);
	},

	// ---------------------------------------------------------------- export

	// The item's PDF that has answers to export, if there is one
	answeredPDF(item) {
		let answered = new Set(Object.values(this.store.threads)
			.filter(t => t.libraryID === item?.libraryID && this.hasAnswer(t))
			.map(t => t.attachmentKey));
		return this.attachmentsForItem(item).find(a => a.isPDFAttachment() && answered.has(a.key)) || null;
	},

	markdownToText(md) {
		return String(md || "")
			.replace(/```[^\n]*\n?/g, "")
			.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "")
			.replace(/\*\*([^*]+)\*\*/g, "$1")
			.replace(/__([^_]+)__/g, "$1")
			.replace(/(^|[^*\w])\*([^*\n]+)\*(?=[^*\w]|$)/g, "$1$2")
			.replace(/(^|[^_\w])_([^_\n]+)_(?=[^_\w]|$)/g, "$1$2")
			.replace(/`([^`]+)`/g, "$1")
			.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1 ($2)")
			.replace(/^[ \t]*[-*+][ \t]+/gm, "• ")
			.trim();
	},

	// The comment a highlight gets in the exported PDF: the question, then the answers
	exportComment(annotation) {
		let comment = this.plainComment(annotation);
		let thread = this.getThread(this.threadID(annotation));
		if (!this.hasAnswer(thread)) return comment;
		let parts = [];
		thread.messages.forEach((m, i) => {
			if (m.role === "user") {
				parts.push(i === 0 ? (comment.trim() || m.content) : "Follow-up: " + m.content);
			}
			else {
				parts.push(`AI answer (${this.answererName(m.model)}):\n${this.markdownToText(m.content)}`);
			}
		});
		return parts.join("\n\n");
	},

	// pdf-lib and the margin note layout, loaded the first time they're needed
	pdfTools() {
		if (!this._pdfTools) {
			let scope = {};
			Services.scriptloader.loadSubScript(this.rootURI + "content/lib/pdf-lib.min.js", scope);
			Services.scriptloader.loadSubScript(this.rootURI + "content/margin-notes.js", scope);
			this._pdfTools = { PDFLib: scope.PDFLib, MarginNotes: scope.PBMarginNotes };
		}
		return this._pdfTools;
	},

	// The boxes drawn in the margin next to an answered highlight
	marginBlocks(annotation, thread) {
		let comment = this.plainComment(annotation).trim();
		let blocks = [];
		thread.messages.forEach((m, i) => {
			if (m.role === "user") {
				blocks.push({ style: "question", text: i === 0 ? (comment || m.content) : m.content });
			}
			else {
				blocks.push({ style: "label", text: `AI answer · ${this.answererName(m.model)}` });
				blocks.push({ style: "answer", text: this.markdownToText(m.content) });
			}
		});
		return blocks;
	},

	// Adds a margin column with the Q&A next to each answered highlight. Returns the new PDF
	// bytes and which highlights got a complete box.
	async addMarginNotes(bytes, annotations) {
		let notes = [];
		for (let a of annotations) {
			let thread = this.getThread(this.threadID(a));
			if (!this.hasAnswer(thread)) continue;
			let position;
			try {
				position = JSON.parse(a.annotationPosition);
			}
			catch (e) {
				continue;
			}
			if (!Array.isArray(position?.rects) || !position.rects.length) continue;
			notes.push({
				key: a.key,
				pageIndex: position.pageIndex,
				rects: position.rects,
				color: a.annotationColor,
				blocks: this.marginBlocks(a, thread),
			});
		}
		if (!notes.length) return { bytes, complete: new Set(), total: 0 };
		let { PDFLib, MarginNotes } = this.pdfTools();
		let result = await MarginNotes.add(PDFLib, bytes, notes);
		let complete = new Set([...result.placed].filter(key => !result.partial.has(key)));
		return { bytes: result.bytes, complete, total: notes.length };
	},

	// Like Zotero's File › Export PDF, with the questions and answers drawn in a margin next to
	// the highlights. The annotations in Zotero are not changed.
	async writeAnnotatedPDF(attachment, path) {
		let worker = Zotero.PDFWorker;
		if (typeof worker?._query !== "function" || typeof worker?._enqueue !== "function") {
			throw this.userError("This Zotero version doesn't support this export. Use File › Export PDF instead.");
		}
		let source = await attachment.getFilePathAsync();
		if (!source) throw this.userError("The PDF file is missing.");
		let items = attachment.getAnnotations().filter(a => !a.annotationIsExternal);
		let sourceBytes = await IOUtils.read(source);
		let margin = { bytes: sourceBytes, complete: new Set(), total: 0, failed: false };
		try {
			margin = { ...(await this.addMarginNotes(sourceBytes, items)), failed: false };
		}
		catch (e) {
			// For example an encrypted PDF. Export with the answers in the comments only.
			Zotero.logError(e);
			margin.failed = true;
		}
		let annotations = items
			.map(a => ({
				id: a.key,
				type: a.annotationType,
				authorName: a.annotationAuthorName || Zotero.Users.getName(a.createdByUserID) || "",
				// A highlight with a complete box in the margin keeps just the question as its comment
				comment: margin.complete.has(a.key)
					? this.plainComment(a)
					: this.exportComment(a),
				color: a.annotationColor,
				position: JSON.parse(a.annotationPosition),
				dateModified: Zotero.Date.sqlToISO8601(a.dateModified),
				tags: a.getTags().map(x => x.tag),
			}));
		// The worker action was renamed in Zotero 10; the data it takes is the same
		let action = parseInt(Zotero.version, 10) >= 10 ? "pdf.writeAnnotations" : "export";
		let written = await worker._enqueue(async () => {
			let buf = new Uint8Array(margin.bytes).buffer;
			// Never leave Zotero's shared PDF queue waiting on us
			let timer;
			let timeout = new Promise((resolve, reject) => {
				timer = setTimeout(() => reject(this.userError("Writing the PDF took too long. Try again.")), 3 * 60 * 1000);
			});
			let res;
			try {
				res = await Promise.race([worker._query(action, { buf, annotations }, [buf]), timeout]);
			}
			finally {
				clearTimeout(timer);
			}
			if (!res?.buf) throw this.userError("Zotero couldn't write the PDF.");
			await IOUtils.write(path, new Uint8Array(res.buf));
			return annotations.length;
		}, true);
		return { annotations: written, ...margin };
	},

	async exportPDF(item, win) {
		let attachment = this.answeredPDF(item);
		if (!attachment) return;
		try {
			let { FilePicker } = ChromeUtils.importESModule("chrome://zotero/content/modules/filePicker.mjs");
			let fp = new FilePicker();
			fp.init(win, "Export PDF with answers", fp.modeSave);
			fp.appendFilter("PDF", "*.pdf");
			let name = (attachment.attachmentFilename || "Paper.pdf").replace(/\.pdf$/i, "");
			fp.defaultString = `${name} (with answers).pdf`;
			let rv = await fp.show();
			if (rv !== fp.returnOK && rv !== fp.returnReplace) return;
			let path = fp.file;
			this.exportStatus.set(item.id, { text: "Exporting…" });
			this.refreshSections();
			let result = await this.writeAnnotatedPDF(attachment, path);
			let text = "Saved " + PathUtils.filename(path) + ".";
			if (result.failed) {
				text += " The answers couldn't be drawn in the margin, so they're in the highlights' comments.";
			}
			else if (result.complete.size < result.total) {
				let n = result.total - result.complete.size;
				text += ` ${n} ${n === 1 ? "answer didn't" : "answers didn't"} fully fit in the margin; the full text is in the highlight's comment.`;
			}
			this.exportStatus.set(item.id, { text, path });
		}
		catch (e) {
			Zotero.logError(e);
			this.exportStatus.set(item.id, { text: e.userMessage || ("Export failed: " + e.message) });
		}
		this.refreshSections();
	},

	async showInPDF(thread) {
		let attachment = Zotero.Items.getByLibraryAndKey(thread.libraryID, thread.attachmentKey);
		if (!attachment) return;
		await Zotero.Reader.open(attachment.id, { annotationID: thread.annotationKey });
	},
};
