/* global Zotero, ChromeUtils, document, window */
(function () {
	const PREF = "extensions.paperbuddy.";

	function buddy() {
		return Zotero.PaperBuddy;
	}

	function provider() {
		return Zotero.Prefs.get(PREF + "provider", true) === "openai" ? "openai" : "anthropic";
	}

	// Labels show their value attribute, descriptions their text
	function setLabel(id, text) {
		let el = document.getElementById(id);
		if (!el) return;
		if (el.localName === "label") el.value = text;
		else el.textContent = text;
	}

	const MODEL_HINT = "Claude models and the models from your pi config. Refresh list adds the models your server offers.";

	// Only the fields for the current provider are shown
	function updateVisibility() {
		let anthropic = provider() === "anthropic";
		for (let id of ["pb-effort-label", "pb-effort-row", "pb-anthropic-model-label", "pb-anthropic-model"]) {
			document.getElementById(id).hidden = !anthropic;
		}
		for (let id of ["pb-openai-url-label", "pb-openai-url", "pb-openai-model-label", "pb-openai-model"]) {
			document.getElementById(id).hidden = anthropic;
		}
	}

	function showManual(open) {
		document.getElementById("pb-manual").hidden = !open;
		setLabel("pb-manual-toggle", open ? "Hide manual setup" : "Set up a model by hand…");
	}

	// Opens the manual setup when the current model isn't one the list knows
	function currentModelIsListed() {
		let b = buddy();
		let current = b.choiceValue(b.currentChoice());
		return !!b.currentChoice().model && b.modelChoices().some(c => c.group !== "Current setting" && b.choiceValue(c) === current);
	}

	function setStatus(text) {
		setLabel("pb-key-status", text);
	}

	function showKeyOwner() {
		let local = provider() === "openai" && buddy().isLocalURL(buddy().baseURL);
		setLabel("pb-key-for", `For ${keyOwner()}. Stored in Zotero's password manager, not in the settings file.`
			+ (local ? " Local servers usually don't need a key." : ""));
	}

	// Who the key field is for: Anthropic, or the host of the OpenAI-compatible URL
	function keyOwner() {
		if (provider() === "anthropic") return "Anthropic";
		return buddy().hostOf(buddy().baseURL) || "the OpenAI-compatible URL";
	}

	// Set while the key field holds something typed or pasted but not saved yet
	let keyDirty = false;

	async function showKey() {
		let input = document.getElementById("pb-key");
		let key = await buddy().getAPIKey(provider());
		showKeyOwner();
		if (keyDirty) {
			setStatus("Not saved yet. Click Save.");
			return;
		}
		input.value = key;
		setStatus(key ? "A key is saved." : "No key saved yet.");
	}

	async function saveKey() {
		let input = document.getElementById("pb-key");
		try {
			await buddy().setAPIKey(provider(), input.value);
			keyDirty = false;
			setStatus(input.value.trim() ? "Key saved." : "Key removed.");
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
		let picker = document.getElementById("pb-model-picker");
		if (picker) buddy().fillModelMenu(picker);
	}

	async function refreshModels() {
		setLabel("pb-model-status", "Refreshing…");
		await buddy().loadPiModels();
		let notes = [];
		let pi = buddy().piModels.length;
		notes.push(pi ? `${pi} models from pi.` : "No pi config found.");
		if (provider() === "anthropic") notes.push(`${buddy().ANTHROPIC_MODELS.length} Claude models.`);
		if (provider() === "openai" && buddy().baseURL) {
			try {
				let ids = await buddy().fetchEndpointModels();
				notes.push(`${ids.length} models from ${buddy().hostOf(buddy().baseURL)}.`);
			}
			catch (e) {
				notes.push(`Couldn't list the models of ${buddy().hostOf(buddy().baseURL)}: ${e.userMessage || e.message}`);
			}
		}
		fillPicker();
		setLabel("pb-model-status", notes.join(" "));
	}

	async function checkForUpdates() {
		let button = document.getElementById("pb-update-check");
		button.disabled = true;
		setLabel("pb-update-status", "Checking…");
		try {
			let { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
			let addon = await AddonManager.getAddonByID(buddy().id);
			if (!addon) throw new Error("The plugin wasn't found in the add-on manager.");
			let result = await new Promise((resolve) => {
				addon.findUpdates({
					onUpdateAvailable(addon, install) {
						setLabel("pb-update-status", `Installing version ${install.version}…`);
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
			setLabel("pb-update-status", result);
		}
		catch (e) {
			Zotero.logError(e);
			setLabel("pb-update-status", "Couldn't check for updates: " + e.message);
		}
		// After an update the plugin restarts and this pane may already be gone
		if (button.isConnected) button.disabled = false;
	}

	function init() {
		let input = document.getElementById("pb-key");
		if (!input || input.dataset.pbInit) return !!input;
		input.dataset.pbInit = "1";

		input.addEventListener("input", () => {
			keyDirty = true;
		});
		document.getElementById("pb-key-save").addEventListener("command", saveKey);
		document.getElementById("pb-key-test").addEventListener("command", async () => {
			await saveKey();
			await testKey();
		});

		let picker = document.getElementById("pb-model-picker");
		picker.addEventListener("command", () => {
			if (picker.value) buddy().applyChoice(picker.value);
		});
		document.getElementById("pb-model-refresh").addEventListener("command", refreshModels);
		setLabel("pb-model-status", MODEL_HINT);

		let toggle = document.getElementById("pb-manual-toggle");
		let flip = () => showManual(document.getElementById("pb-manual").hidden);
		toggle.addEventListener("click", flip);
		toggle.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				flip();
			}
		});

		// The key and the picker depend on the provider, the URL and the model
		// The URL pref changes on every keystroke, so wait until typing pauses
		let symbols = [];
		let keyTimer = null;
		for (let name of ["provider", "openaiBaseURL", "openaiModel", "anthropicModel"]) {
			symbols.push(Zotero.Prefs.registerObserver(PREF + name, () => {
				fillPicker();
				if (name === "provider") {
					keyDirty = false; // a typed key was for the other provider
					updateVisibility();
				}
				if (name === "provider" || name === "openaiBaseURL") {
					clearTimeout(keyTimer);
					keyTimer = setTimeout(showKey, 400);
				}
			}, true));
		}
		window.addEventListener("unload", () => {
			for (let symbol of symbols) Zotero.Prefs.unregisterObserver(symbol);
		}, { once: true });

		let system = document.getElementById("pb-system");
		system.value = Zotero.Prefs.get(PREF + "systemPrompt", true) || "";
		system.placeholder = buddy().DEFAULT_SYSTEM_PROMPT;
		system.addEventListener("change", () => {
			Zotero.Prefs.set(PREF + "systemPrompt", system.value, true);
		});

		setLabel("pb-version", `Paper Buddy ${buddy().version}`);
		document.getElementById("pb-update-check").addEventListener("command", checkForUpdates);

		updateVisibility();
		fillPicker();
		showManual(!currentModelIsListed());
		buddy().loadPiModels().then(fillPicker);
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
