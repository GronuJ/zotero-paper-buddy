/* global Zotero, Services, Components */
var chromeHandle;

function install() {}

async function startup({ id, version, rootURI }) {
	await Zotero.initializationPromise;

	var aomStartup = Components.classes["@mozilla.org/addons/addon-manager-startup;1"]
		.getService(Components.interfaces.amIAddonManagerStartup);
	var manifestURI = Services.io.newURI(rootURI + "manifest.json");
	chromeHandle = aomStartup.registerChrome(manifestURI, [
		["content", "paperbuddy", rootURI + "content/"],
	]);

	Services.scriptloader.loadSubScript(rootURI + "content/buddy.js");
	await Zotero.PaperBuddy.startup({ id, version, rootURI });

	for (let win of Zotero.getMainWindows()) {
		Zotero.PaperBuddy.onMainWindowLoad(win);
	}
}

function onMainWindowLoad({ window }) {
	Zotero.PaperBuddy?.onMainWindowLoad(window);
}

function onMainWindowUnload({ window }) {
	Zotero.PaperBuddy?.onMainWindowUnload(window);
}

function shutdown() {
	if (Zotero.PaperBuddy) {
		for (let win of Zotero.getMainWindows()) {
			Zotero.PaperBuddy.onMainWindowUnload(win);
		}
		Zotero.PaperBuddy.shutdown();
		delete Zotero.PaperBuddy;
	}
	if (chromeHandle) {
		chromeHandle.destruct();
		chromeHandle = null;
	}
}

function uninstall() {}
