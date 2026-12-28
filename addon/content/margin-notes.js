/* Paper Buddy: draws question-and-answer notes in a margin column added to the right of each page.
 * Loaded into a plain scope object next to pdf-lib (Zotero) or with vm (tests). Defines
 * PBMarginNotes.add(PDFLib, bytes, notes, options) on that scope.
 *
 * notes: [{ key, pageIndex, rects: [[x1, y1, x2, y2], ...], color: "#e56eee",
 *           blocks: [{ style: "question" | "label" | "answer", text }] }]
 * Returns { bytes, placed: Set(keys), partial: Set(keys) }. Notes not in placed (rotated pages,
 * no room) or in partial (cut short) should keep their full text in the highlight's comment.
 */
/* eslint-disable no-var */
var PBMarginNotes = {
	COLUMN: 250, // width added to each page, in points
	FONT_SIZE: 8,
	MIN_FONT_SIZE: 6,
	EDGE: 10, // space between the page and the boxes, and around the column
	PAD: 6, // inside a box
	GAP: 6, // between boxes

	// Common characters the standard PDF fonts can't draw
	REPLACEMENTS: {
		"≈": "~", "≠": "!=", "≤": "<=", "≥": ">=", "→": "->", "←": "<-", "↔": "<->", "⇒": "=>",
		"−": "-", "‐": "-", "‑": "-", "′": "'", "″": "\"", "∼": "~", " ": " ",
		"α": "alpha", "β": "beta", "γ": "gamma", "δ": "delta", "ε": "epsilon", "θ": "theta",
		"λ": "lambda", "μ": "mu", "π": "pi", "ρ": "rho", "σ": "sigma", "τ": "tau", "φ": "phi",
		"χ": "chi", "ψ": "psi", "ω": "omega", "Δ": "Delta", "Σ": "Sigma", "Ω": "Omega",
		"ł": "l", "Ł": "L", "ı": "i", "đ": "d", "Đ": "D", "ħ": "h", "ŀ": "l",
		"√": "sqrt", "∞": "inf", "∑": "sum", "∈": "in", "∀": "for all", "∃": "exists",
	},

	async add(PDFLib, bytes, notes, options = {}) {
		let { PDFDocument, StandardFonts, rgb } = PDFLib;
		let column = options.column || this.COLUMN;
		// Copy into this realm's Uint8Array; pdf-lib checks the type with instanceof
		let doc = await PDFDocument.load(new Uint8Array(bytes), { updateMetadata: false });
		let fonts = {
			regular: await doc.embedFont(StandardFonts.Helvetica),
			bold: await doc.embedFont(StandardFonts.HelveticaBold),
		};
		let charset = new Set(fonts.regular.getCharacterSet());
		let placed = new Set();
		let partial = new Set();

		let byPage = new Map();
		for (let note of notes) {
			if (!byPage.has(note.pageIndex)) byPage.set(note.pageIndex, []);
			byPage.get(note.pageIndex).push(note);
		}

		doc.getPages().forEach((page, index) => {
			// Widening a rotated page would add the column at the wrong side
			if (page.getRotation().angle % 360) return;
			let crop = page.getCropBox();
			let media = page.getMediaBox();
			let colX = crop.x + crop.width;
			let right = Math.max(media.x + media.width, colX + column);
			page.setMediaBox(media.x, media.y, right - media.x, media.height);
			page.setCropBox(crop.x, crop.y, crop.width + column, crop.height);
			page.drawRectangle({ x: colX, y: crop.y, width: column, height: crop.height, color: rgb(0.955, 0.955, 0.96) });
			page.drawLine({
				start: { x: colX, y: crop.y },
				end: { x: colX, y: crop.y + crop.height },
				thickness: 0.5,
				color: rgb(0.8, 0.8, 0.82),
			});

			let pageNotes = byPage.get(index);
			if (!pageNotes) return;
			let area = {
				x: colX + this.EDGE,
				width: column - 2 * this.EDGE,
				top: crop.y + crop.height - this.EDGE * 2,
				bottom: crop.y + this.EDGE * 2,
			};
			let sorted = pageNotes
				.map(note => ({ note, anchor: this.anchor(note.rects) }))
				.filter(n => n.anchor)
				.sort((a, b) => b.anchor.top - a.anchor.top || a.anchor.x - b.anchor.x);

			let boxes = null;
			for (let size = this.FONT_SIZE; size >= this.MIN_FONT_SIZE - 0.01; size -= 0.5) {
				boxes = this.layout(sorted, area, size, fonts, charset);
				if (boxes.fits) break;
			}
			if (!boxes.fits) boxes = this.layoutTruncated(sorted, area, this.MIN_FONT_SIZE, fonts, charset);

			for (let box of boxes.items) {
				this.draw(page, box, area, fonts, rgb);
				placed.add(box.note.key);
				if (box.truncated) partial.add(box.note.key);
			}
		});

		return { bytes: await doc.save(), placed, partial };
	},

	// Where a highlight starts: the top of its first line, and the height to point the connector at.
	// For a tall box such as a figure, that's near its top rather than its middle.
	anchor(rects) {
		if (!Array.isArray(rects) || !rects.length) return null;
		let first = rects.reduce((a, b) => (b[3] > a[3] ? b : a));
		let top = Math.max(...rects.map(r => r[3]));
		let height = first[3] - first[1];
		return { top, x: first[0], y: height > 30 ? first[3] - 10 : (first[1] + first[3]) / 2 };
	},

	toRGB(rgb, hex, mix = 0) {
		let m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
		let n = m ? parseInt(m[1], 16) : 0xa28ae5;
		let c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => (v / 255) * (1 - mix) + mix);
		return rgb(c[0], c[1], c[2]);
	},

	clean(text, charset) {
		let out = "";
		text = String(text || "").normalize("NFC").replace(/\r\n?/g, "\n").replace(/\t/g, " ")
			.replace(/√([\p{L}\p{N}]+)/gu, "sqrt($1)")
			// Superscripts the font lacks: 10⁻⁴ becomes 10^-4, while x² stays as it is
			.replace(/[¹²³\u2070-\u207f]+/g, run => ([...run].every(c => charset.has(c.codePointAt(0))) ? run : "^" + run.normalize("NFKD")));
		for (let ch of text) {
			if (ch === "\n" || charset.has(ch.codePointAt(0))) {
				out += ch;
				continue;
			}
			if (this.REPLACEMENTS[ch] !== undefined) {
				out += this.REPLACEMENTS[ch];
				continue;
			}
			// Drop accents and subscripts the font lacks, otherwise a placeholder
			let base = ch.normalize("NFKD").replace(/[̀-ͯ]/g, "");
			out += base && [...base].every(c => charset.has(c.codePointAt(0))) ? base : (/\p{C}/u.test(ch) ? "" : "?");
		}
		return out;
	},

	wrap(text, font, size, width) {
		let lines = [];
		for (let para of text.split("\n")) {
			if (!para.trim()) {
				lines.push("");
				continue;
			}
			let line = "";
			for (let word of para.split(/ +/)) {
				let candidate = line ? line + " " + word : word;
				if (font.widthOfTextAtSize(candidate, size) <= width) {
					line = candidate;
					continue;
				}
				if (line) lines.push(line);
				// Break words that are wider than the whole line, such as URLs
				line = "";
				for (let ch of word) {
					if (line && font.widthOfTextAtSize(line + ch, size) > width) {
						lines.push(line);
						line = "";
					}
					line += ch;
				}
			}
			if (line) lines.push(line);
		}
		// No blank lines at the start or end, and never two in a row
		return lines.filter((l, i, a) => l || (i > 0 && i < a.length - 1 && a[i - 1]));
	},

	// Lines of one box at a font size, each with its own font, size, color and height
	boxLines(note, size, width, fonts, charset) {
		let lines = [];
		note.blocks.forEach((block, i) => {
			let style = {
				question: { font: fonts.bold, size, shade: 0.1 },
				label: { font: fonts.bold, size: size - 1, shade: null },
				answer: { font: fonts.regular, size, shade: 0.18 },
			}[block.style] || { font: fonts.regular, size, shade: 0.18 };
			let wrapped = this.wrap(this.clean(block.text, charset), style.font, style.size, width);
			wrapped.forEach((text, j) => {
				lines.push({
					text,
					...style,
					// Space before a new question or answer label
					before: j === 0 && i > 0 && block.style !== "answer" ? size * 0.6 : 0,
					height: text ? style.size * 1.28 : style.size * 0.5,
				});
			});
		});
		return lines;
	},

	measure(lines) {
		return lines.reduce((h, l) => h + l.before + l.height, 0) + 2 * this.PAD;
	},

	layout(sorted, area, size, fonts, charset) {
		let textWidth = area.width - 2 * this.PAD - 3;
		let items = sorted.map(({ note, anchor }) => {
			let lines = this.boxLines(note, size, textWidth, fonts, charset);
			return { note, anchor, lines, height: this.measure(lines), size };
		});
		// Each box as close to its highlight as it can be, without overlapping the one above
		let floor = area.top;
		for (let item of items) {
			item.top = Math.min(item.anchor.top + 2, floor);
			floor = item.top - item.height - this.GAP;
		}
		// Push boxes up from the bottom if the last ones don't fit
		let limit = area.bottom;
		for (let i = items.length - 1; i >= 0; i--) {
			let item = items[i];
			if (item.top - item.height < limit) item.top = limit + item.height;
			limit = item.top + this.GAP;
		}
		let fits = !items.length || items[0].top <= area.top + 0.01;
		return { items, fits };
	},

	// Last resort: smallest font, top to bottom, cutting boxes short where the page runs out
	layoutTruncated(sorted, area, size, fonts, charset) {
		let textWidth = area.width - 2 * this.PAD - 3;
		let all = sorted.map(({ note }) => this.boxLines(note, size, textWidth, fonts, charset));
		// The least a box needs: its first few lines and the "more in the comment" line
		let least = all.map(lines => this.measure(lines.slice(0, 4)) + size * 1.28 + 2 + this.GAP);
		let items = [];
		let floor = area.top;
		sorted.forEach(({ note, anchor }, i) => {
			// Leave every later box room for at least that much
			let reserve = least.slice(i + 1).reduce((a, b) => a + b, 0);
			let lines = all[i];
			let top = Math.min(anchor.top + 2, floor);
			let room = top - Math.max(area.bottom, area.bottom + reserve);
			let truncated = false;
			while (lines.length && this.measure(lines) > room) {
				lines.pop();
				truncated = true;
			}
			if (truncated) {
				// Make room for the note that says where the rest is
				while (lines.length && this.measure(lines) + size * 1.28 > room) lines.pop();
				if (lines.length < 2) return;
				lines.push({ text: "(More in this highlight's comment.)", font: fonts.regular, size: size - 1, shade: 0.45, before: 2, height: size * 1.28 });
			}
			let height = this.measure(lines);
			items.push({ note, anchor, lines, height, size, top, truncated });
			floor = top - height - this.GAP;
		});
		return { items, fits: true };
	},

	draw(page, box, area, fonts, rgb) {
		let color = this.toRGB(rgb, box.note.color);
		let bottom = box.top - box.height;
		// A dot in the page's right margin, level with the highlight, and a dashed line from it to
		// the box. Staying in the margin keeps the line off the paper's text.
		let pageEdge = area.x - this.EDGE;
		page.drawCircle({ x: pageEdge - 12, y: box.anchor.y, size: 2.4, color });
		page.drawLine({
			start: { x: pageEdge - 9, y: box.anchor.y },
			end: { x: area.x, y: box.top - this.PAD - box.size * 0.4 },
			thickness: 0.6,
			color,
			opacity: 0.8,
			dashArray: [2, 2],
		});
		page.drawRectangle({
			x: area.x,
			y: bottom,
			width: area.width,
			height: box.height,
			color: rgb(1, 1, 1),
			borderColor: this.toRGB(rgb, box.note.color, 0.45),
			borderWidth: 0.6,
		});
		page.drawRectangle({ x: area.x, y: bottom, width: 3, height: box.height, color });
		let y = box.top - this.PAD;
		let label = rgb(0.36, 0.25, 0.72);
		for (let line of box.lines) {
			y -= line.before + line.height;
			if (!line.text) continue;
			page.drawText(line.text, {
				x: area.x + this.PAD + 3,
				y: y + line.size * 0.28,
				size: line.size,
				font: line.font,
				color: line.shade === null ? label : rgb(line.shade, line.shade, line.shade),
			});
		}
	},
};

// loadSubScript scope, vm context or CommonJS
if (typeof this === "object" && this) this.PBMarginNotes = PBMarginNotes;
if (typeof module === "object" && module.exports) module.exports = PBMarginNotes;
