<div align="center">

<img src="addon/content/icons/app-icon.svg" width="104" alt="Paper Buddy logo">

# Paper Buddy for Zotero

**Highlight a passage, ask your question, and read the answer right next to the paper.**

[![Latest release](https://img.shields.io/github/v/release/GronuJ/zotero-paper-buddy?label=release&color=8a3fd1)](https://github.com/GronuJ/zotero-paper-buddy/releases/latest)
[![Zotero 7 to 11](https://img.shields.io/badge/Zotero-7%20to%2011-cc2936)](https://www.zotero.org)
[![Check](https://img.shields.io/github/actions/workflow/status/GronuJ/zotero-paper-buddy/check.yml?branch=main&label=check)](https://github.com/GronuJ/zotero-paper-buddy/actions/workflows/check.yml)
[![MIT license](https://img.shields.io/github/license/GronuJ/zotero-paper-buddy?color=555)](LICENSE)

[Download](https://github.com/GronuJ/zotero-paper-buddy/releases/latest) · [Getting started](#getting-started) · [Changelog](CHANGELOG.md) · [Report a bug](https://github.com/GronuJ/zotero-paper-buddy/issues/new/choose)

</div>

Paper Buddy adds an AI reading companion to Zotero's PDF reader. When a sentence is unclear, a method looks shaky or a figure doesn't add up, ask about it without leaving the page. The model reads the whole paper, so its answers refer to what the paper actually says, with page numbers. Each answer stays attached to the highlight it belongs to.

It works with Claude and with any OpenAI-compatible API, from GWDG SAIA to a model running on your own machine. You bring your own key. Supports Zotero 7 to 11.

> A community plugin, not made or endorsed by Anthropic or the Zotero project.

![A highlighted sentence in "Attention Is All You Need", with the question "Why sqrt(dk), not dk?" and its answer in the Paper Buddy panel](docs/images/answer.png)

## What it does

- **Ask where you read.** Select text, type your question into the box that appears, and press Enter. The passage is highlighted, and the answer shows up in the side panel a few seconds later.
- **Answers grounded in the paper.** The full text goes along with every question, so the model can point you to where the paper explains something, or tell you that it doesn't. With Claude the paper is cached, so further questions on the same paper are much cheaper.
- **Conversations, not one-off answers.** Ask a follow-up under any answer, and the model remembers what it already said about that passage.
- **Figures and tables too.** Draw a box around a figure and ask about it. The model sees the image itself.
- **Share your review.** Export a copy of the PDF in which every question and answer sits in a margin column next to its passage, like comments in Word. It reads the same in any PDF viewer, so it's ready to send to a co-author.
- **Keeps a record.** All Q&A on a paper is also saved in a note on the paper, which syncs with your library and imports into Obsidian.
- **Your choice of model.** Switch models from a dropdown in the panel. It lists Claude models, any models you've set up in the [pi](https://pi.dev) CLI, and whatever your OpenAI-compatible endpoint serves.

## See it in action

These screenshots show Paper Buddy on [Attention Is All You Need](https://arxiv.org/abs/1706.03762) in Zotero, with unedited answers from Qwen 3.5 on GWDG SAIA.

**Select a passage and ask.** The question box sits in Zotero's own highlight popup.

<img src="docs/images/ask.png" width="620" alt="Zotero's popup for selected text, with a question typed into the Paper Buddy box">

**Question a claim, follow up, or ask about a figure.**

| Follow-ups | Figures |
|:---:|:---:|
| <img src="docs/images/follow-up.png" width="320" alt="Asked whether the authors tested a claim, the model says no and points to Table 3, then answers a follow-up"> | <img src="docs/images/figure.png" width="320" alt="A question about a selected figure, answered with the page that explains it"> |

**Share it.** The exported PDF puts each question and answer next to its passage.

<img src="docs/images/export.png" width="720" alt="A page of the exported PDF, with questions and answers in a column to the right of the page">

## Getting started

1. **Install.** Download the `.xpi` file from the [latest release](https://github.com/GronuJ/zotero-paper-buddy/releases/latest). In Firefox, right-click the link and choose **Save Link As…**, or Firefox tries to install it itself. In Zotero, open **Tools › Plugins**, click the gear icon, choose **Install Plugin From File…** and pick the file.
2. **Add a key.** Open **Zotero › Settings › Paper Buddy** (on Windows and Linux, **Edit › Settings › Paper Buddy**). Pick a model, paste your API key and click **Test**, which saves the key and tries it. See [Providers](#providers) for where to get a key.
3. **Ask.** Open a PDF, select a passage and type your question into **Ask about this…**. The answer appears in the **Paper Buddy** section of the right-hand pane.

Paper Buddy updates itself. Zotero checks for new versions about once a day, and **Settings › Paper Buddy › Check for updates** checks right away.

## Providers

**Claude (Anthropic).** Create a key in the [Anthropic Console](https://console.anthropic.com/settings/keys) and pick a Claude model from the list. The default is `claude-opus-5-5`. To use a model that isn't listed, click **Set up a model by hand…** and type its ID.

**GWDG SAIA, Ollama, llama.cpp or another OpenAI-compatible API.** Click **Set up a model by hand…**, choose **OpenAI-compatible** and enter the server URL:

| Service | Server URL |
|---|---|
| GWDG SAIA ([get a key](https://docs.hpc.gwdg.de/services/ai-services/saia/index.html)) | `https://chat-ai.academiccloud.de/v1` |
| Ollama | `http://localhost:11434/v1` |
| llama.cpp server | `http://localhost:8080/v1` |

Click **Refresh list** to load the models the endpoint serves, then pick one. Each URL keeps its own key, and local servers work without one. Questions about figures need a model that accepts images.

**pi users.** If you use the [pi](https://pi.dev) coding agent, the models in `~/.pi/agent/models.json` show up in the model list automatically. Paper Buddy reads only their names and URLs, never the API keys in that file. If the file is somewhere else, set the hidden pref `extensions.paperbuddy.piModelsPath`.

## Using it

**Other ways to ask.** Any highlight in your question color that has a comment appears in the panel as "Not asked yet", with **Ask** and **Ask all** buttons. You can also right-click an annotation and choose **Ask Paper Buddy**. Or turn on **Ask automatically when I stop typing a comment**. This only applies to highlights you comment on this computer, not to ones that arrive through sync.

**Follow-ups.** Each highlight is its own conversation. A follow-up sends the highlight, the paper and the conversation so far, so the model sees its earlier answers. **Ask again** starts the conversation over.

**Deleting.** **Delete** under an answer removes the question, its answers and the highlight, after you confirm. This can't be undone, and the deletion syncs.

**Sharing a reviewed paper.** Click **Export PDF with answers…** at the bottom of the panel. The copy gets a column on the right of each page, with each question and its answers in a box next to the highlighted passage. On busy pages the text gets smaller, and if a box still doesn't fit, it's cut short and the full conversation goes into that highlight's comment. The copy contains all your annotations in every color, so check it before you send it. Your library isn't changed, and Zotero's own **File › Export PDF…** still exports your annotations without the answers.

**Obsidian.** The Q&A is kept in a "Paper Buddy Q&A" note on the paper, so any importer that brings in child notes picks it up. With the [Zotero Integration](https://github.com/mgmeyers/obsidian-zotero-integration) plugin, add this to your import template:

```
{% for note in notes %}{% if "Paper Buddy" in note.note %}
## Questions about this paper
{{note.note}}
{% endif %}{% endfor %}
```

## Settings

| Setting | Default | What it does |
|---|---|---|
| Effort | High | How much Claude thinks before answering (Anthropic only) |
| Question color | Magenta | Highlights in this color with a comment count as questions |
| Answer length | Short | Short (2–4 sentences), Medium or Detailed |
| Send the full text of the paper with each question | On | Lets the model use the whole paper, not just the highlight |
| Keep a "Paper Buddy Q&A" note on each paper | On | Saves the questions and answers in a note that syncs |
| Ask automatically when I stop typing a comment | Off | Sends a commented highlight a few seconds after you stop typing |
| Custom instructions | Empty | Your own system prompt. Leave it empty for the default |

API keys are stored in Zotero's password manager, not in the settings file.

## Privacy

Nothing leaves your computer until you ask a question. When you do, Paper Buddy sends the question, the highlighted text, the paper's title, authors and year and, if enabled, the paper's full text to the provider you chose, and nowhere else. Questions about figures also send the image. With a local model, nothing leaves your machine at all.

## Known limitations

- Editing a comment after it has been answered doesn't send it again. Use **Ask again**.
- Conversations are stored on the computer where you asked them, in `paper-buddy.json` in your Zotero data folder. The Q&A note syncs, but the panel on another computer won't show those conversations.
- The Q&A note is rewritten whenever an answer changes, so your own edits to it are lost.
- With OpenAI-compatible models, papers longer than about 48,000 characters are cut to the part around the highlight. The hidden pref `extensions.paperbuddy.maxContextChars` changes that.
- The panel can't display LaTeX, so models are asked to write math in plain text or Unicode.

## Contributing

Bug reports, ideas and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). Includes [pdf-lib](https://github.com/Hopding/pdf-lib) 1.17.1 (MIT) for the PDF export.
