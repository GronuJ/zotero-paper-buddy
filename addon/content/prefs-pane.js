/* global Zotero, ChromeUtils, document, window */
(function () {
	const PREF = "extensions.claudepaperbuddy.";

	function buddy() {
		return Zotero.ClaudePaperBuddy;
	}

	function provider() {
		return Zotero.Prefs.get(PREF + "provider", true) === "openai" ? "openai" : "anthropic";
	}

	function setLabel(id, text) {
		let label = document.getElementById(id);
		if (label) label.value = text;
	}

	function setStatus(text) {
		setLabel("cpb-key-status", text);
	}

	// Who the key field is for: Anthropic, or the host of the OpenAI-compatible URL
	function keyOwner() {
		if (provider() === "anthropic") return "Anthropic";
		return buddy().hostOf(buddy().baseURL) || "the OpenAI-compatible URL";
	}

	// Set while the key field holds something typed or pasted but not saved yet
	let keyDirty = false;

	async function showKey() {
		let input = document.getElementById("cpb-key");
		let key = await buddy().getAPIKey(provider());
		if (keyDirty) {
			setStatus(`Click Save key to save it for ${keyOwner()}.`);
			return;
		}
		input.value = key;
		let local = provider() === "openai" && buddy().isLocalURL(buddy().baseURL);
		setStatus(key
			? `A key is saved for ${keyOwner()}.`
			: `No key saved for ${keyOwner()} yet.` + (local ? " A local server may not need one." : ""));
	}

	async function saveKey() {
		let input = document.getElementById("cpb-key");
		try {
			await buddy().setAPIKey(provider(), input.value);
			keyDirty = false;
			setStatus(input.value.trim() ? `Key saved for ${keyOwner()}.` : `Key removed for ${keyOwner()}.`);
		}
		catch (e) {
			Zotero.logError(e);
			setStatus("Couldn't save the key: " + e.message);
		}
	}

	async function testKey() {
		setStatus("Testing…");
		try {
			let result = await buddy().testConnection();
			setStatus(result);
		}
		catch (e) {
			setStatus(e.userMessage || ("Test failed: " + e.message));
		}
	}

	function fillPicker() {
		let picker = document.getElementById("cpb-model-picker");
		if (picker) buddy().fillModelMenu(picker);
	}

	async function refreshModels() {
		setLabel("cpb-model-status", "Refreshing…");
		await buddy().loadPiModels();
		let notes = [];
		let pi = buddy().piModels.length;
		notes.push(pi ? `${pi} models from pi.` : "No pi config found.");
		if (buddy().baseURL) {
			try {
				let ids = await buddy().fetchEndpointModels();
				notes.push(`${ids.length} models from ${buddy().hostOf(buddy().baseURL)}.`);
			}
			catch (e) {
				notes.push(`Couldn't list the models of ${buddy().hostOf(buddy().baseURL)}: ${e.userMessage || e.message}`);
			}
		}
		fillPicker();
		setLabel("cpb-model-status", notes.join(" "));
	}

	async function checkForUpdates() {
		let button = document.getElementById("cpb-update-check");
		button.disabled = true;
		setLabel("cpb-update-status", "Checking…");
		try {
			let { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
			let addon = await AddonManager.getAddonByID(buddy().id);
			if (!addon) throw new Error("The plugin wasn't found in the add-on manager.");
			let result = await new Promise((resolve) => {
				addon.findUpdates({
					onUpdateAvailable(addon, install) {
						setLabel("cpb-update-status", `Installing version ${install.version}…`);
						install.addListener({
							onDownloadFailed: () => resolve("The download failed. Try again later."),
							onInstallFailed: () => resolve("The update couldn't be installed."),
							onInstallCancelled: () => resolve("The update was cancelled."),
							onInstallEnded: () => resolve(`Updated to version ${install.version}.`),
							onInstallPostponed: () => resolve(`Version ${install.version} is installed when you restart Zotero.`),
						});
						install.install();
					},
					onNoUpdateAvailable() {
						resolve(`You have the latest version (${addon.version}).`);
					},
					onUpdateFinished(addon, error) {
						if (error) resolve("Couldn't check for updates. Check your internet connection.");
					},
				}, AddonManager.UPDATE_WHEN_USER_REQUESTED);
			});
			setLabel("cpb-update-status", result);
		}
		catch (e) {
			Zotero.logError(e);
			setLabel("cpb-update-status", "Couldn't check for updates: " + e.message);
		}
		// After an update the plugin restarts and this pane may already be gone
		if (button.isConnected) button.disabled = false;
	}

	function init() {
		let input = document.getElementById("cpb-key");
		if (!input || input.dataset.cpbInit) return !!input;
		input.dataset.cpbInit = "1";

		input.addEventListener("input", () => {
			keyDirty = true;
		});
		document.getElementById("cpb-key-save").addEventListener("command", saveKey);
		document.getElementById("cpb-key-test").addEventListener("command", async () => {
			await saveKey();
			await testKey();
		});

		let picker = document.getElementById("cpb-model-picker");
		picker.addEventListener("command", () => {
			if (picker.value) buddy().applyChoice(picker.value);
		});
		document.getElementById("cpb-model-refresh").addEventListener("command", refreshModels);

		// The key and the picker depend on the provider, the URL and the model
		// The URL pref changes on every keystroke, so wait until typing pauses
		let symbols = [];
		let keyTimer = null;
		for (let name of ["provider", "openaiBaseURL", "openaiModel", "anthropicModel"]) {
			symbols.push(Zotero.Prefs.registerObserver(PREF + name, () => {
				fillPicker();
				if (name === "provider") keyDirty = false; // a typed key was for the other provider
				if (name === "provider" || name === "openaiBaseURL") {
					clearTimeout(keyTimer);
					keyTimer = setTimeout(showKey, 400);
				}
			}, true));
		}
		window.addEventListener("unload", () => {
			for (let symbol of symbols) Zotero.Prefs.unregisterObserver(symbol);
		}, { once: true });

		let system = document.getElementById("cpb-system");
		system.value = Zotero.Prefs.get(PREF + "systemPrompt", true) || "";
		system.placeholder = buddy().DEFAULT_SYSTEM_PROMPT;
		system.addEventListener("change", () => {
			Zotero.Prefs.set(PREF + "systemPrompt", system.value, true);
		});

		setLabel("cpb-version", `Installed version: ${buddy().version}`);
		document.getElementById("cpb-update-check").addEventListener("command", checkForUpdates);

		buddy().loadPiModels().then(fillPicker);
		fillPicker();
		showKey();
		return true;
	}

	// The pane's markup may not be in the document yet when this script runs
	let tries = 0;
	(function attempt() {
		if (init() || ++tries > 50) return;
		setTimeout(attempt, 100);
	})();
})();
