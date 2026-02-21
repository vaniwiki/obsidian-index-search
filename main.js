/*
 * Index Search Plugin for Obsidian
 * Fuzzy search across VANIWIKI's curated scripture index
 *
 * Searches 11,800+ entries from:
 * - A-Z alphabetical index files (index/A.md through Z.md)
 * - Extracted entry files (index/entries/*.md)
 * - Meta category files (index/meta/*.md)
 */

const { Plugin, SuggestModal, Notice, addIcon, MarkdownRenderer, Component, ItemView } = require('obsidian');

// Custom icon: magnifying glass with "i" inside
addIcon('index-search', '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="42" cy="42" r="30"/><line x1="64" y1="64" x2="90" y2="90"/><circle cx="42" cy="30" r="3" fill="currentColor" stroke="none"/><line x1="42" y1="39" x2="42" y2="56"/></g>');

// ─────────────────────────────────────────────────────────────────────────────
// CONSTANTS
// ─────────────────────────────────────────────────────────────────────────────

const AZ_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
const INDEX_DIR = 'index';
const ENTRIES_DIR = 'index/entries';
const META_DIR = 'index/meta';
const MAX_RESULTS = 50;
const SIDEBAR_VIEW_TYPE = 'index-browser';

// Files to skip in meta directory
const META_SKIP = new Set(['CLAUDE.md', '_WIKI-ARTICLE-MAPPING.md']);

// Book path prefixes → display names (checked longest-first)
const BOOK_MAP = [
	['books/kb', 'Kṛṣṇa Book'],
	['books/nod', 'Nectar of Devotion'],
	['books/tlc', 'Teachings of Lord Caitanya'],
	['books/lob', 'Light of the Bhāgavata'],
	['books/ssr', 'Science of Self-Realization'],
	['books/', 'Other Books'],
	['bg', 'Bhagavad-gītā'],
	['sb', 'Śrīmad-Bhāgavatam'],
	['cc', 'Śrī Caitanya-caritāmṛta'],
	['iso', 'Śrī Īśopaniṣad'],
	['noi', 'Nectar of Instruction'],
];

// Canonical display order for book groups
const BOOK_ORDER = [
	'Bhagavad-gītā', 'Śrīmad-Bhāgavatam', 'Śrī Caitanya-caritāmṛta',
	'Śrī Īśopaniṣad', 'Nectar of Instruction',
	'Kṛṣṇa Book', 'Nectar of Devotion', 'Teachings of Lord Caitanya',
	'Light of the Bhāgavata', 'Science of Self-Realization', 'Other Books', 'Other',
];

function getBookName(path) {
	for (const [prefix, name] of BOOK_MAP) {
		if (path.startsWith(prefix)) return name;
	}
	return 'Other';
}

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Strip diacritical marks for search matching.
 * "Kṛṣṇa" → "krsna", "Caitanya" → "caitanya"
 */
function normalize(str) {
	return str
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase();
}

/**
 * Extract display text from a wiki-link reference.
 * [[sb/1/2/3#purport|SB 1.2.3]] → "SB 1.2.3"
 * **[[cc/madhya/24/74#translation|Madhya 24.74]]** → "Madhya 24.74"
 */
function extractRefDisplay(text) {
	const refs = [];
	// Match wiki-links: optional bold markers, [[path|display]]
	const re = /\*{0,2}\[\[[^\]|]+\|([^\]]+)\]\]\*{0,2}/g;
	let m;
	while ((m = re.exec(text)) !== null) {
		refs.push(m[1].trim());
	}
	return refs;
}

/**
 * Score a search match. Higher = better.
 */
function scoreMatch(termNorm, queryNorm) {
	if (termNorm === queryNorm) return 100;
	if (termNorm.startsWith(queryNorm)) return 90;

	// Word boundary match: any word in the term starts with query
	const words = termNorm.split(/[\s\-,;()]+/);
	for (const w of words) {
		if (w && w.startsWith(queryNorm)) return 80;
	}

	if (termNorm.includes(queryNorm)) return 60;

	// Subsequence: all query chars appear in order
	let qi = 0;
	for (let i = 0; i < termNorm.length && qi < queryNorm.length; i++) {
		if (termNorm[i] === queryNorm[qi]) qi++;
	}
	if (qi === queryNorm.length) return 40;

	return 0;
}

/**
 * Extract a heading's section from an A-Z file.
 * Returns the lines between the matched ### heading and the next ### or ***.
 */
function extractSection(content, heading) {
	const lines = content.split('\n');
	let inSection = false;
	const out = [];

	for (const line of lines) {
		if (line.startsWith('### ')) {
			if (inSection) break;
			const h = line.slice(4).trim();
			const clean = h.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
			if (clean === heading || h === heading) {
				inSection = true;
				continue;
			}
		}
		if (inSection && (line.startsWith('## ') || line.startsWith('***'))) break;
		if (inSection) out.push(line);
	}
	return out.join('\n');
}

/**
 * Parse "See also:" lines from content.
 * Returns array of { display, term, _isSeeAlso }.
 */
function parseSeeAlso(content) {
	const targets = [];
	const lines = content.split('\n');
	for (const line of lines) {
		const trimmed = line.trim();
		const match = trimmed.match(/^\*See also:\*\s+(.+)$/);
		if (!match) continue;

		const parts = match[1].split(';');
		for (const part of parts) {
			let p = part.trim();
			if (!p) continue;

			const linkMatch = p.match(/\[([^\]]+)\]\(([^)]+)\)/);
			if (linkMatch) {
				let display = linkMatch[1];
				const afterLink = p.slice(p.indexOf(')') + 1).trim();
				if (afterLink) display += ' ' + afterLink;
				targets.push({ display, term: linkMatch[1], _isSeeAlso: true });
			} else {
				p = p.replace(/^"(.+)"$/, '$1');
				targets.push({ display: p, term: p, _isSeeAlso: true });
			}
		}
	}
	return targets;
}

/**
 * Parse all wiki-link references from content.
 * Returns array of { display, path, anchor, context, fullLink, isBold }.
 */
function parseAllReferences(content) {
	const refs = [];
	const lines = content.split('\n');
	const seen = new Set();

	for (const line of lines) {
		const trimmed = line.trim();
		if (trimmed.startsWith('#') || trimmed === '---' || trimmed.startsWith('***')) continue;
		if (trimmed.startsWith('*See')) continue;
		if (!trimmed.includes('[[')) continue;

		// Extract context once from text before the first [[
		let context = '';
		const firstLink = trimmed.indexOf('[[');
		if (firstLink > 0) {
			let before = trimmed.slice(0, firstLink);
			before = before.replace(/^\*\s+/, '');   // strip bullet marker
			before = before.replace(/\*{1,2}/g, ''); // strip bold/italic
			before = before.replace(/[,\s]+$/, '');   // strip trailing comma/space
			context = before.trim();
		}

		// Find all wiki-links on this line, all share the same context
		const re = /(\*{0,2})\[\[([^\]|]+?)(?:\|([^\]]+))?\]\]\1/g;
		let m;
		while ((m = re.exec(trimmed)) !== null) {
			const isBold = m[1] === '**';
			const fullLink = m[2];
			const display = (m[3] || m[2]).trim();

			// Dedup by link + context (same verse under different sub-entries is kept)
			const dedupKey = fullLink + '|' + context;
			if (seen.has(dedupKey)) continue;
			seen.add(dedupKey);

			const hashIdx = fullLink.indexOf('#');
			const path = hashIdx >= 0 ? fullLink.slice(0, hashIdx) : fullLink;
			const anchor = hashIdx >= 0 ? fullLink.slice(hashIdx + 1) : null;

			refs.push({ display, path, anchor, context, fullLink, isBold });
		}
	}
	return refs;
}

// ─────────────────────────────────────────────────────────────────────────────
// INDEX BUILDER
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Parse a single A-Z file and return IndexEntry objects.
 */
function parseAZFile(content, letter, filePath) {
	const entries = [];
	const lines = content.split('\n');
	let i = 0;

	while (i < lines.length) {
		const line = lines[i];

		// Look for ### headings (H3 = index entry)
		if (!line.startsWith('### ')) {
			i++;
			continue;
		}

		const headingRaw = line.slice(4).trim();
		let term, entryFile = null, heading;

		// Check if heading is a link: ### [Display Text](../entries/file.md)
		const linkMatch = headingRaw.match(/^\[([^\]]+)\]\((\.\.\/)?(entries\/[^)]+\.md)\)$/);
		if (linkMatch) {
			term = linkMatch[1];
			entryFile = INDEX_DIR + '/' + linkMatch[3];
			heading = term;
		} else {
			term = headingRaw;
			heading = headingRaw;
		}

		// Collect body lines until next *** or ### or end
		i++;
		const bodyLines = [];
		while (i < lines.length) {
			const bl = lines[i];
			if (bl.startsWith('***') || bl.startsWith('### ')) break;
			bodyLines.push(bl);
			i++;
		}

		// Parse body: extract preview refs and See/See also
		let preview = '';
		let seeTarget = null;
		const nonEmpty = bodyLines.filter(l => l.trim().length > 0);

		for (const bl of nonEmpty) {
			const trimmed = bl.trim();

			// Check for "See:" redirect (not "See also:")
			const seeMatch = trimmed.match(/^\*See:\*\s*(.+)$/);
			if (seeMatch) {
				// Extract plain text from the see target
				seeTarget = seeMatch[1]
					.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')  // md links
					.replace(/\[\[([^\]|]+)\|?([^\]]*)\]\]/g, (_, p, d) => d || p)  // wiki links
					.trim();
				continue;
			}

			// Skip "See also:" and "See all" lines
			if (trimmed.startsWith('*See also:*')) continue;
			if (trimmed.startsWith('*→ See all')) continue;

			// Extract preview from first line with refs (including bullet lines)
			if (!preview && trimmed.includes('[[')) {
				const refs = extractRefDisplay(trimmed);
				if (refs.length > 0) {
					preview = refs.slice(0, 2).join(', ');
					if (refs.length > 2) preview += ', ...';
				}
			}
		}

		entries.push({
			term,
			termNormalized: normalize(term),
			letter,
			source: 'az',
			preview,
			entryFile,
			azFile: filePath,
			heading,
			seeTarget,
			metaFilePath: null
		});

		// Don't increment i here — we stopped at *** or ### which the outer loop handles
	}

	return entries;
}

/**
 * Parse an entry file (index/entries/*.md).
 * Returns a single IndexEntry or null.
 */
function parseEntryFile(content, filePath) {
	const lines = content.split('\n');
	let term = null;
	let preview = '';

	for (const line of lines) {
		const trimmed = line.trim();

		// H1 heading = term name
		if (!term && trimmed.startsWith('# ') && !trimmed.startsWith('## ')) {
			term = trimmed.slice(2).trim();
			continue;
		}

		// First line with wiki-link refs = preview
		if (term && !preview && trimmed.includes('[[')) {
			const refs = extractRefDisplay(trimmed);
			if (refs.length > 0) {
				preview = refs.slice(0, 2).join(', ');
				if (refs.length > 2) preview += ', ...';
			}
		}

		// Stop scanning after we have both
		if (term && preview) break;
	}

	if (!term) return null;

	return {
		term,
		termNormalized: normalize(term),
		letter: term[0] ? term[0].normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase() : '?',
		source: 'entry',
		preview,
		entryFile: filePath,
		azFile: null,
		heading: term,
		seeTarget: null,
		metaFilePath: null
	};
}

/**
 * Parse a meta file (index/meta/*.md).
 * Returns a single IndexEntry or null.
 */
function parseMetaFile(content, filePath) {
	const lines = content.split('\n');
	let title = null;
	let description = null;
	let inFrontmatter = false;

	for (const line of lines) {
		const trimmed = line.trim();

		if (trimmed === '---') {
			if (!inFrontmatter) {
				inFrontmatter = true;
				continue;
			} else {
				break; // end of frontmatter
			}
		}

		if (inFrontmatter) {
			const titleMatch = trimmed.match(/^title:\s*"?([^"]+)"?$/);
			if (titleMatch) title = titleMatch[1].trim();

			const descMatch = trimmed.match(/^description:\s*"?([^"]+)"?$/);
			if (descMatch) description = descMatch[1].trim();
		}
	}

	// Fallback to H1 heading if no frontmatter title
	if (!title) {
		for (const line of lines) {
			if (line.trim().startsWith('# ') && !line.trim().startsWith('## ')) {
				title = line.trim().slice(2).trim();
				break;
			}
		}
	}

	if (!title) return null;

	return {
		term: title,
		termNormalized: normalize(title),
		letter: null,
		source: 'meta',
		preview: description || '',
		entryFile: null,
		azFile: null,
		heading: title,
		seeTarget: null,
		metaFilePath: filePath
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// SEARCH MODAL
// ─────────────────────────────────────────────────────────────────────────────

class IndexSearchModal extends SuggestModal {
	constructor(app, entries) {
		super(app);
		this.entries = entries;
		this.drillEntry = null;
		this.drillRefs = [];
		this.drillSeeAlso = [];
		this._lastSuggestions = [];
		this._savedQuery = '';
		this._keyOnly = false;
		this._previewOn = false;
		this._metaAlone = false;
		this._previewEl = null;
		this._previewComponent = null;
		this._previewLinktext = null;

		this.setPlaceholder('Search scripture index...');
		this.setInstructions([
			{ command: 'Tab', purpose: 'Expand references' },
			{ command: 'Enter', purpose: 'Open entry' },
			{ command: 'Cmd+Enter', purpose: 'Open in new tab' },
			{ command: 'Cmd', purpose: 'Toggle preview' },
			{ command: 'Esc', purpose: 'Close' }
		]);

		// Tab: drill into selected entry
		this.scope.register([], 'Tab', (evt) => {
			if (this.drillEntry) return false;
			const selectedEl = this.resultContainerEl?.querySelector('.suggestion-item.is-selected');
			if (!selectedEl) return false;
			const allItems = Array.from(this.resultContainerEl.querySelectorAll('.suggestion-item'));
			const index = allItems.indexOf(selectedEl);
			if (index >= 0 && index < this._lastSuggestions.length) {
				this.drillInto(this._lastSuggestions[index]);
			}
			return false;
		});

		// Escape: exit drill before Obsidian's modal close handler
		// Must use DOM capture phase — scope.register runs too late
		this.inputEl.addEventListener('keydown', (evt) => {
			if (evt.key === 'Escape' && this.drillEntry) {
				evt.preventDefault();
				evt.stopPropagation();
				this.exitDrill();
			}
		}, true);

		// Backspace on empty input: exit drill
		this.scope.register([], 'Backspace', (evt) => {
			if (this.drillEntry && this.inputEl.value === '') {
				this.exitDrill();
				return false;
			}
		});

		// Cmd+Enter: open in new tab (SuggestModal only registers bare Enter)
		this.scope.register(['Mod'], 'Enter', (evt) => {
			const selectedEl = this.resultContainerEl?.querySelector('.suggestion-item.is-selected');
			if (!selectedEl) return false;
			const allItems = Array.from(this.resultContainerEl.querySelectorAll('.suggestion-item'));
			const index = allItems.indexOf(selectedEl);
			if (index >= 0 && index < this._lastSuggestions.length) {
				this.selectSuggestion(this._lastSuggestions[index], evt);
			}
			return false;
		});

		// Cmd+B: toggle key verses only
		this.scope.register(['Mod'], 'b', (evt) => {
			if (!this.drillEntry) return;
			this._keyOnly = !this._keyOnly;
			new Notice(this._keyOnly ? 'Showing key verses only' : 'Showing all references');
			this.inputEl.dispatchEvent(new Event('input'));
			return false;
		});

		// Arrow keys: trigger preview if preview mode is on
		this.scope.register([], 'ArrowDown', () => {
			this._metaAlone = false;
			if (this._previewOn) {
				requestAnimationFrame(() => this._previewSelected());
			}
		});
		this.scope.register([], 'ArrowUp', () => {
			this._metaAlone = false;
			if (this._previewOn) {
				requestAnimationFrame(() => this._previewSelected());
			}
		});

		// Cmd tap: toggle preview mode
		// Track whether Meta was pressed alone (no combo key)
		this.modalEl.addEventListener('keydown', (evt) => {
			if (evt.key === 'Meta') {
				this._metaAlone = true;
			} else {
				this._metaAlone = false;
			}
		});
		this.modalEl.addEventListener('keyup', (evt) => {
			if (evt.key === 'Meta' && this._metaAlone) {
				this._previewOn = !this._previewOn;
				new Notice(this._previewOn ? 'Preview on' : 'Preview off');
				if (this._previewOn) {
					requestAnimationFrame(() => this._previewSelected());
				} else {
					this._stopPreview();
				}
			}
			this._metaAlone = false;
		});
	}

	/**
	 * Show a custom preview panel for the currently selected suggestion.
	 * Uses MarkdownRenderer instead of hover-link to avoid auto-close issues.
	 */
	async _previewSelected() {
		const selectedEl = this.resultContainerEl?.querySelector('.suggestion-item.is-selected');
		if (!selectedEl) return;
		const linktext = selectedEl.dataset.previewLink;
		if (!linktext) return;

		// Don't re-render the same file
		if (this._previewLinktext === linktext && this._previewEl) return;
		this._previewLinktext = linktext;

		// Resolve file path (strip anchor)
		const hashIdx = linktext.indexOf('#');
		const filePath = hashIdx >= 0 ? linktext.slice(0, hashIdx) : linktext;
		const subpath = hashIdx >= 0 ? linktext.slice(hashIdx + 1) : null;

		const file = this.app.metadataCache.getFirstLinkpathDest(filePath, '');
		if (!file) return;

		// Create preview panel if it doesn't exist
		if (!this._previewEl) {
			this._previewEl = document.createElement('div');
			this._previewEl.className = 'index-search-preview-panel';
			this.modalEl.appendChild(this._previewEl);
		}

		// Clean up previous render component
		if (this._previewComponent) {
			this._previewComponent.unload();
		}
		this._previewComponent = new Component();
		this._previewComponent.load();

		this._previewEl.empty();

		try {
			let content = await this.app.vault.read(file);

			// If there's a subpath (anchor), try to extract just that section
			if (subpath) {
				const section = this._extractAnchorSection(content, subpath);
				if (section) content = section;
			}

			// Truncate very long content for performance
			const lines = content.split('\n');
			if (lines.length > 120) {
				content = lines.slice(0, 120).join('\n') + '\n\n*...*';
			}

			await MarkdownRenderer.render(
				this.app, content, this._previewEl, file.path, this._previewComponent
			);
		} catch (err) {
			this._previewEl.setText('Preview unavailable');
		}
	}

	/**
	 * Extract a section from markdown content by heading anchor.
	 */
	_extractAnchorSection(content, anchor) {
		const lines = content.split('\n');
		const anchorLower = anchor.toLowerCase().replace(/-/g, ' ');
		let inSection = false;
		let sectionLevel = 0;
		const out = [];

		for (const line of lines) {
			const headingMatch = line.match(/^(#{1,6})\s+(.+)/);
			if (headingMatch) {
				const level = headingMatch[1].length;
				const text = headingMatch[2].trim().toLowerCase();
				if (inSection && level <= sectionLevel) break;
				if (!inSection && text === anchorLower) {
					inSection = true;
					sectionLevel = level;
					out.push(line);
					continue;
				}
			}
			if (inSection) out.push(line);
		}
		return out.length > 0 ? out.join('\n') : null;
	}

	/**
	 * Remove the preview panel.
	 */
	_stopPreview() {
		if (this._previewComponent) {
			this._previewComponent.unload();
			this._previewComponent = null;
		}
		if (this._previewEl) {
			this._previewEl.remove();
			this._previewEl = null;
		}
		this._previewLinktext = null;
	}

	onClose() {
		this._stopPreview();
	}

	async drillInto(entry) {
		// Follow "See:" redirects first
		if (entry.seeTarget) {
			const targetNorm = normalize(entry.seeTarget);
			const target = this.entries.find(e => e.termNormalized === targetNorm && !e.seeTarget);
			if (target) entry = target;
		}

		let content = '';
		if (entry.entryFile) {
			const file = this.app.vault.getAbstractFileByPath(entry.entryFile);
			if (file) content = await this.app.vault.read(file);
		} else if (entry.azFile && entry.heading) {
			const file = this.app.vault.getAbstractFileByPath(entry.azFile);
			if (file) {
				const full = await this.app.vault.read(file);
				content = extractSection(full, entry.heading);
			}
		}

		const refs = parseAllReferences(content);
		const seeAlso = parseSeeAlso(content);

		if (refs.length === 0 && seeAlso.length === 0) {
			new Notice('No references found for this entry');
			return;
		}

		this.drillEntry = entry;
		this.drillRefs = refs;
		this.drillSeeAlso = seeAlso;
		this._previewLinktext = null; // Reset so preview updates on next arrow
		this._savedQuery = this.inputEl.value;
		this.inputEl.value = '';
		this.inputEl.placeholder = `${entry.term} — ${refs.length} references (Esc to go back)`;
		this.setInstructions([
			{ command: 'Enter', purpose: 'Open reference' },
			{ command: 'Cmd+B', purpose: 'Key verses only' },
			{ command: 'Cmd+Enter', purpose: 'Open in new tab' },
			{ command: 'Cmd', purpose: 'Toggle preview' },
			{ command: 'Esc', purpose: 'Back to search' }
		]);
		this.inputEl.dispatchEvent(new Event('input'));
	}

	exitDrill() {
		this.drillEntry = null;
		this.drillRefs = [];
		this.drillSeeAlso = [];
		this._keyOnly = false;
		this._previewLinktext = null; // Reset so preview updates
		this.inputEl.value = this._savedQuery;
		this.inputEl.placeholder = 'Search scripture index...';
		this.setInstructions([
			{ command: 'Tab', purpose: 'Expand references' },
			{ command: 'Enter', purpose: 'Open entry' },
			{ command: 'Cmd+Enter', purpose: 'Open in new tab' },
			{ command: 'Cmd', purpose: 'Toggle preview' },
			{ command: 'Esc', purpose: 'Close' }
		]);
		this.inputEl.dispatchEvent(new Event('input'));
	}

	/**
	 * Group refs by book, sort groups canonically, annotate first-in-group.
	 */
	_groupRefs(refs) {
		// Bucket by book
		const buckets = {};
		for (const ref of refs) {
			const book = getBookName(ref.path);
			if (!buckets[book]) buckets[book] = [];
			buckets[book].push(ref);
		}

		// Sort buckets by canonical order
		const sortedBooks = Object.keys(buckets).sort((a, b) => {
			const ai = BOOK_ORDER.indexOf(a);
			const bi = BOOK_ORDER.indexOf(b);
			return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
		});

		// Flatten with grouping annotations
		const result = [];
		for (const book of sortedBooks) {
			const items = buckets[book];
			for (let i = 0; i < items.length; i++) {
				const ref = Object.assign({}, items[i]);
				ref._bookName = book;
				ref._isFirstInGroup = (i === 0);
				ref._groupCount = items.length;
				result.push(ref);
			}
		}
		return result;
	}

	getSuggestions(query) {
		if (this.drillEntry) {
			// Drill-down mode: show/filter references
			let refs = this.drillRefs;
			if (this._keyOnly) {
				refs = refs.filter(ref => ref.isBold);
			}
			let seeAlso = this.drillSeeAlso;
			if (query && query.trim().length > 0) {
				const qNorm = normalize(query.trim());
				refs = refs.filter(ref =>
					normalize(ref.display).includes(qNorm) ||
					normalize(ref.context).includes(qNorm)
				);
				seeAlso = seeAlso.filter(sa =>
					normalize(sa.display).includes(qNorm) ||
					normalize(sa.term).includes(qNorm)
				);
			}
			const grouped = this._groupRefs(refs);

			// Append see-also items at end
			if (seeAlso.length > 0) {
				for (let i = 0; i < seeAlso.length; i++) {
					const sa = Object.assign({}, seeAlso[i]);
					sa._isFirstSeeAlso = (i === 0);
					sa._seeAlsoCount = seeAlso.length;
					grouped.push(sa);
				}
			}

			this._lastSuggestions = grouped;
			return grouped;
		}

		// Normal search mode
		if (!query || query.trim().length === 0) {
			this._lastSuggestions = this.entries.slice(0, MAX_RESULTS);
			return this._lastSuggestions;
		}

		const queryNorm = normalize(query.trim());
		const scored = [];

		for (const entry of this.entries) {
			const score = scoreMatch(entry.termNormalized, queryNorm);
			if (score > 0) {
				scored.push({ entry, score });
			}
		}

		scored.sort((a, b) => {
			if (b.score !== a.score) return b.score - a.score;
			return a.entry.termNormalized.localeCompare(b.entry.termNormalized);
		});

		this._lastSuggestions = scored.slice(0, MAX_RESULTS).map(s => s.entry);
		return this._lastSuggestions;
	}

	/**
	 * Get the preview linktext for an index entry.
	 */
	_getEntryLinktext(item) {
		if (item.entryFile) return item.entryFile;
		if (item.metaFilePath) return item.metaFilePath;
		if (item.azFile) return item.azFile;
		return null;
	}

	renderSuggestion(item, el) {
		if (this.drillEntry) {
			// ── See-also items ──
			if (item._isSeeAlso) {
				if (item._isFirstSeeAlso) {
					const header = document.createElement('div');
					header.className = 'index-search-group-header index-search-seealso-header';
					header.innerHTML =
						'<span class="index-search-group-name">See also</span>' +
						'<span class="index-search-group-count">(' + item._seeAlsoCount + ')</span>';
					el.before(header);
				}
				const container = el.createDiv({ cls: 'index-search-seealso' });
				container.createSpan({ cls: 'index-search-seealso-arrow', text: '→' });
				container.createSpan({ cls: 'index-search-seealso-term', text: item.display });
				return;
			}

			// ── Drill-down: insert group header before first item in each book ──
			if (item._isFirstInGroup) {
				const header = document.createElement('div');
				header.className = 'index-search-group-header';
				header.innerHTML =
					'<span class="index-search-group-name">' + item._bookName + '</span>' +
					'<span class="index-search-group-count">(' + item._groupCount + ')</span>';
				el.before(header);
			}

			// ── Render reference ──
			const container = el.createDiv({ cls: 'index-search-ref' });
			const display = container.createSpan({ cls: 'index-search-ref-display' });
			display.setText(item.display);
			if (item.isBold) display.addClass('index-search-ref-bold');
			if (item.anchor) {
				container.createSpan({
					cls: 'index-search-ref-anchor',
					text: item.anchor
				});
			}
			if (item.context) {
				container.createSpan({
					cls: 'index-search-ref-context',
					text: item.context
				});
			}

			// Store preview link for keyboard preview
			const drillLink = item.anchor ? item.path + '#' + item.anchor : item.path;
			if (drillLink) el.dataset.previewLink = drillLink;
			return;
		}

		// ── Normal: render index entry ──
		const container = el.createDiv({ cls: 'index-search-item' });

		const topRow = container.createDiv({ cls: 'index-search-top' });
		const termEl = topRow.createSpan({ cls: 'index-search-term' });

		if (item.seeTarget) {
			termEl.appendText(item.term);
			termEl.createSpan({
				cls: 'index-search-see',
				text: ` → See: ${item.seeTarget}`
			});
		} else {
			termEl.setText(item.term);
		}

		const badge = topRow.createSpan({ cls: 'index-search-badge' });
		if (item.source === 'meta') {
			badge.setText('Category');
			badge.addClass('index-search-badge-meta');
		} else {
			badge.setText(item.letter || '?');
		}

		if (item.preview) {
			container.createDiv({
				cls: 'index-search-preview',
				text: item.preview
			});
		}

		// Store preview link for keyboard preview
		const linktext = this._getEntryLinktext(item);
		const subpath = (!item.entryFile && !item.metaFilePath && item.azFile && item.heading)
			? item.heading : null;
		if (linktext) {
			el.dataset.previewLink = subpath ? linktext + '#' + subpath : linktext;
		}
	}

	selectSuggestion(item, evt) {
		// Intercept see-also: chain-navigate instead of closing modal
		if (this.drillEntry && item._isSeeAlso) {
			const termNorm = normalize(item.term);
			const target = this.entries.find(e =>
				e.termNormalized === termNorm && !e.seeTarget
			);
			if (target) {
				this.drillInto(target);
			} else {
				// Try fuzzy: term starts with the see-also term
				const fuzzy = this.entries.find(e =>
					e.termNormalized.startsWith(termNorm) && !e.seeTarget
				);
				if (fuzzy) {
					this.drillInto(fuzzy);
				} else {
					new Notice(`Entry not found: ${item.term}`);
				}
			}
			return;
		}
		super.selectSuggestion(item, evt);
	}

	onChooseSuggestion(item, evt) {
		const newTab = evt.metaKey || evt.ctrlKey;

		if (this.drillEntry) {
			// ── Drill-down: open reference ──
			const leaf = newTab
				? this.app.workspace.getLeaf('tab')
				: this.app.workspace.getLeaf(false);
			const file = this.app.metadataCache.getFirstLinkpathDest(item.path, '');
			if (file) {
				if (item.anchor) {
					leaf.openFile(file, { eState: { subpath: '#' + item.anchor } });
				} else {
					leaf.openFile(file);
				}
			} else {
				new Notice(`File not found: ${item.path}`);
			}
			return;
		}

		// ── Normal: open entry ──
		this.navigateTo(item, newTab);
	}

	navigateTo(entry, newTab) {
		if (entry.seeTarget) {
			const targetNorm = normalize(entry.seeTarget);
			const target = this.entries.find(e => e.termNormalized === targetNorm && !e.seeTarget);
			if (target) entry = target;
		}

		const leaf = newTab
			? this.app.workspace.getLeaf('tab')
			: this.app.workspace.getLeaf(false);

		if (entry.source === 'meta' && entry.metaFilePath) {
			const file = this.app.vault.getAbstractFileByPath(entry.metaFilePath);
			if (file) leaf.openFile(file);
		} else if (entry.entryFile) {
			const file = this.app.vault.getAbstractFileByPath(entry.entryFile);
			if (file) {
				leaf.openFile(file);
			} else {
				new Notice(`Entry file not found: ${entry.entryFile}`);
			}
		} else if (entry.azFile) {
			const file = this.app.vault.getAbstractFileByPath(entry.azFile);
			if (file) {
				leaf.openFile(file, { eState: { subpath: '#' + entry.heading } });
			}
		}
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// SIDEBAR INDEX BROWSER
// ─────────────────────────────────────────────────────────────────────────────

class SidebarIndexView extends ItemView {
	constructor(leaf, plugin) {
		super(leaf);
		this.plugin = plugin;
		this._activeLetter = 'A';
		this._drillEntry = null;
		this._drillRefs = [];
		this._drillSeeAlso = [];
		this._filterText = '';
		this._keyOnly = false;
	}

	getViewType() { return SIDEBAR_VIEW_TYPE; }
	getDisplayText() { return 'Index Browser'; }
	getIcon() { return 'book-open-text'; }

	async onOpen() {
		this.contentEl.addClass('sidebar-index-view');
		this.render();
	}

	async onClose() {
		this.contentEl.empty();
	}

	render() {
		this.contentEl.empty();

		// ── Letter tabs ──
		const tabBar = this.contentEl.createDiv({ cls: 'sib-tabs' });
		for (const letter of AZ_LETTERS) {
			const tab = tabBar.createSpan({ cls: 'sib-tab', text: letter });
			if (letter === this._activeLetter) tab.addClass('sib-tab-active');

			// Show count badge
			const count = this._getLetterEntries(letter).length;
			if (count > 0) {
				tab.setAttribute('aria-label', `${count} entries`);
			} else {
				tab.addClass('sib-tab-empty');
			}

			tab.addEventListener('click', () => {
				this._activeLetter = letter;
				this._drillEntry = null;
				this._filterText = '';
				this._keyOnly = false;
				this.render();
			});
		}

		// ── Filter input ──
		const filterRow = this.contentEl.createDiv({ cls: 'sib-filter-row' });
		const filterInput = filterRow.createEl('input', {
			cls: 'sib-filter',
			attr: { type: 'text', placeholder: this._drillEntry ? 'Filter references...' : 'Filter entries...' }
		});
		filterInput.value = this._filterText;
		filterInput.addEventListener('input', () => {
			this._filterText = filterInput.value;
			this._renderList();
		});

		// ── Drill header (when inside an entry) ──
		if (this._drillEntry) {
			const drillHeader = this.contentEl.createDiv({ cls: 'sib-drill-header' });
			const backBtn = drillHeader.createSpan({ cls: 'sib-back', text: '←' });
			backBtn.addEventListener('click', () => {
				this._drillEntry = null;
				this._drillRefs = [];
				this._drillSeeAlso = [];
				this._filterText = '';
				this._keyOnly = false;
				this.render();
			});
			drillHeader.createSpan({ cls: 'sib-drill-term', text: this._drillEntry.term });
			const refCount = drillHeader.createSpan({
				cls: 'sib-drill-count',
				text: `${this._drillRefs.length} refs`
			});

			// Key verses toggle
			const keyBtn = drillHeader.createSpan({
				cls: 'sib-key-btn' + (this._keyOnly ? ' sib-key-active' : ''),
				text: 'Key',
				attr: { 'aria-label': 'Toggle key verses only' }
			});
			keyBtn.addEventListener('click', () => {
				this._keyOnly = !this._keyOnly;
				keyBtn.toggleClass('sib-key-active', this._keyOnly);
				this._renderList();
			});
		}

		// ── List container ──
		this._listEl = this.contentEl.createDiv({ cls: 'sib-list' });
		this._renderList();

		// Focus filter
		filterInput.focus();
	}

	_getLetterEntries(letter) {
		return this.plugin.indexEntries.filter(e =>
			e.letter === letter && e.source === 'az'
		);
	}

	_renderList() {
		if (!this._listEl) return;
		this._listEl.empty();

		if (this._drillEntry) {
			this._renderDrillDown();
		} else {
			this._renderEntries();
		}
	}

	_renderEntries() {
		let entries = this._getLetterEntries(this._activeLetter);

		// Filter
		if (this._filterText.trim()) {
			const q = normalize(this._filterText.trim());
			entries = entries.filter(e => e.termNormalized.includes(q));
		}

		if (entries.length === 0) {
			this._listEl.createDiv({ cls: 'sib-empty', text: 'No entries' });
			return;
		}

		// Sort alphabetically
		entries.sort((a, b) => a.termNormalized.localeCompare(b.termNormalized));

		for (const entry of entries) {
			const row = this._listEl.createDiv({ cls: 'sib-entry' });
			const termEl = row.createSpan({ cls: 'sib-entry-term' });
			termEl.setText(entry.term);

			if (entry.seeTarget) {
				row.createSpan({ cls: 'sib-entry-see', text: `→ ${entry.seeTarget}` });
			} else if (entry.preview) {
				row.createSpan({ cls: 'sib-entry-preview', text: entry.preview });
			}

			row.addEventListener('click', () => this._drill(entry));

			// Hover preview
			row.addEventListener('mouseover', (evt) => {
				if (!evt.ctrlKey && !evt.metaKey) return;
				const linktext = entry.entryFile || entry.azFile;
				if (!linktext) return;
				this.app.workspace.trigger('hover-link', {
					event: evt,
					source: 'index-browser',
					hoverParent: this,
					targetEl: row,
					linktext,
					sourcePath: '',
				});
			});
		}
	}

	async _drill(entry) {
		// Follow "See:" redirects
		if (entry.seeTarget) {
			const targetNorm = normalize(entry.seeTarget);
			const target = this.plugin.indexEntries.find(e =>
				e.termNormalized === targetNorm && !e.seeTarget
			);
			if (target) entry = target;
		}

		let content = '';
		if (entry.entryFile) {
			const file = this.app.vault.getAbstractFileByPath(entry.entryFile);
			if (file) content = await this.app.vault.read(file);
		} else if (entry.azFile && entry.heading) {
			const file = this.app.vault.getAbstractFileByPath(entry.azFile);
			if (file) {
				const full = await this.app.vault.read(file);
				content = extractSection(full, entry.heading);
			}
		}

		const refs = parseAllReferences(content);
		const seeAlso = parseSeeAlso(content);

		if (refs.length === 0 && seeAlso.length === 0) {
			new Notice('No references found');
			return;
		}

		this._drillEntry = entry;
		this._drillRefs = refs;
		this._drillSeeAlso = seeAlso;
		this._filterText = '';
		this._keyOnly = false;
		this.render();
	}

	_renderDrillDown() {
		let refs = this._drillRefs;
		let seeAlso = this._drillSeeAlso;

		if (this._keyOnly) {
			refs = refs.filter(r => r.isBold);
		}

		if (this._filterText.trim()) {
			const q = normalize(this._filterText.trim());
			refs = refs.filter(r =>
				normalize(r.display).includes(q) ||
				normalize(r.context).includes(q)
			);
			seeAlso = seeAlso.filter(sa =>
				normalize(sa.display).includes(q) ||
				normalize(sa.term).includes(q)
			);
		}

		// Group by book
		const buckets = {};
		for (const ref of refs) {
			const book = getBookName(ref.path);
			if (!buckets[book]) buckets[book] = [];
			buckets[book].push(ref);
		}

		const sortedBooks = Object.keys(buckets).sort((a, b) => {
			const ai = BOOK_ORDER.indexOf(a);
			const bi = BOOK_ORDER.indexOf(b);
			return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
		});

		if (refs.length === 0 && seeAlso.length === 0) {
			this._listEl.createDiv({ cls: 'sib-empty', text: 'No matching references' });
			return;
		}

		for (const book of sortedBooks) {
			const items = buckets[book];
			// Group header
			const header = this._listEl.createDiv({ cls: 'sib-group-header' });
			header.createSpan({ cls: 'sib-group-name', text: book });
			header.createSpan({ cls: 'sib-group-count', text: `(${items.length})` });

			for (const ref of items) {
				const row = this._listEl.createDiv({ cls: 'sib-ref' });
				const display = row.createSpan({ cls: 'sib-ref-display' });
				display.setText(ref.display);
				if (ref.isBold) display.addClass('sib-ref-bold');

				if (ref.anchor) {
					row.createSpan({ cls: 'sib-ref-anchor', text: ref.anchor });
				}
				if (ref.context) {
					row.createSpan({ cls: 'sib-ref-context', text: ref.context });
				}

				row.addEventListener('click', () => {
					const file = this.app.metadataCache.getFirstLinkpathDest(ref.path, '');
					if (file) {
						const leaf = this.app.workspace.getLeaf(false);
						if (ref.anchor) {
							leaf.openFile(file, { eState: { subpath: '#' + ref.anchor } });
						} else {
							leaf.openFile(file);
						}
					}
				});

				// Hover preview
				row.addEventListener('mouseover', (evt) => {
					if (!evt.ctrlKey && !evt.metaKey) return;
					const linktext = ref.anchor ? ref.path + '#' + ref.anchor : ref.path;
					this.app.workspace.trigger('hover-link', {
						event: evt,
						source: 'index-browser',
						hoverParent: this,
						targetEl: row,
						linktext,
						sourcePath: '',
					});
				});
			}
		}

		// See also section
		if (seeAlso.length > 0) {
			const saHeader = this._listEl.createDiv({ cls: 'sib-group-header sib-seealso-header' });
			saHeader.createSpan({ cls: 'sib-group-name', text: 'See also' });
			saHeader.createSpan({ cls: 'sib-group-count', text: `(${seeAlso.length})` });

			for (const sa of seeAlso) {
				const row = this._listEl.createDiv({ cls: 'sib-seealso' });
				row.createSpan({ cls: 'sib-seealso-arrow', text: '→' });
				row.createSpan({ cls: 'sib-seealso-term', text: sa.display });

				row.addEventListener('click', () => {
					const termNorm = normalize(sa.term);
					const target = this.plugin.indexEntries.find(e =>
						e.termNormalized === termNorm && !e.seeTarget
					);
					if (target) {
						// If different letter, switch tab
						if (target.letter && target.letter !== this._activeLetter) {
							this._activeLetter = target.letter;
						}
						this._drill(target);
					} else {
						// Fuzzy match
						const fuzzy = this.plugin.indexEntries.find(e =>
							e.termNormalized.startsWith(termNorm) && !e.seeTarget
						);
						if (fuzzy) {
							if (fuzzy.letter && fuzzy.letter !== this._activeLetter) {
								this._activeLetter = fuzzy.letter;
							}
							this._drill(fuzzy);
						} else {
							new Notice(`Entry not found: ${sa.term}`);
						}
					}
				});
			}
		}
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// PLUGIN
// ─────────────────────────────────────────────────────────────────────────────

class IndexSearchPlugin extends Plugin {
	async onload() {
		this.indexEntries = [];
		this.isBuilding = false;
		this.styleEl = null;

		// Inject styles
		this.injectStyles();

		// Register sidebar view
		this.registerView(SIDEBAR_VIEW_TYPE, (leaf) => new SidebarIndexView(leaf, this));

		// Build index on load
		await this.buildIndex();

		// Command: Search scripture index
		this.addCommand({
			id: 'search-scripture-index',
			name: 'Search scripture index',
			callback: () => {
				if (this.indexEntries.length === 0) {
					new Notice('Index is empty. Use "Rebuild scripture index cache" to re-parse.');
					return;
				}
				new IndexSearchModal(this.app, this.indexEntries).open();
			}
		});

		// Command: Open index browser sidebar
		this.addCommand({
			id: 'open-index-browser',
			name: 'Open index browser',
			callback: () => this.activateSidebar()
		});

		// Command: Rebuild index
		this.addCommand({
			id: 'rebuild-scripture-index',
			name: 'Rebuild scripture index cache',
			callback: async () => {
				await this.buildIndex();
			}
		});

		// Ribbon icon
		this.addRibbonIcon('book-open-text', 'Search scripture index', () => {
			if (this.indexEntries.length === 0) {
				new Notice('Index is empty. Rebuilding...');
				this.buildIndex().then(() => {
					if (this.indexEntries.length > 0) {
						new IndexSearchModal(this.app, this.indexEntries).open();
					}
				});
				return;
			}
			new IndexSearchModal(this.app, this.indexEntries).open();
		});
	}

	async activateSidebar() {
		const existing = this.app.workspace.getLeavesOfType(SIDEBAR_VIEW_TYPE);
		if (existing.length > 0) {
			this.app.workspace.revealLeaf(existing[0]);
			return;
		}
		const leaf = this.app.workspace.getRightLeaf(false);
		await leaf.setViewState({ type: SIDEBAR_VIEW_TYPE, active: true });
		this.app.workspace.revealLeaf(leaf);
	}

	async buildIndex() {
		if (this.isBuilding) return;
		this.isBuilding = true;

		const startTime = Date.now();
		const entries = [];

		// Track entry files that are already linked from A-Z
		const linkedEntryFiles = new Set();

		// 1. Parse A-Z files in parallel
		const azPromises = AZ_LETTERS.map(async (letter) => {
			const path = `${INDEX_DIR}/${letter}.md`;
			const file = this.app.vault.getAbstractFileByPath(path);
			if (!file) return [];

			try {
				const content = await this.app.vault.read(file);
				const parsed = parseAZFile(content, letter, path);

				// Track linked entry files
				for (const e of parsed) {
					if (e.entryFile) linkedEntryFiles.add(e.entryFile);
				}

				return parsed;
			} catch (err) {
				console.warn(`Index Search: Failed to read ${path}:`, err);
				return [];
			}
		});

		const azResults = await Promise.all(azPromises);
		for (const batch of azResults) {
			entries.push(...batch);
		}

		// 2. Parse entry files (only those NOT linked from A-Z)
		const entriesFolder = this.app.vault.getAbstractFileByPath(ENTRIES_DIR);
		if (entriesFolder && entriesFolder.children) {
			const entryPromises = entriesFolder.children
				.filter(f => f.extension === 'md' && !f.name.startsWith('.'))
				.filter(f => !linkedEntryFiles.has(f.path))
				.map(async (file) => {
					try {
						const content = await this.app.vault.read(file);
						return parseEntryFile(content, file.path);
					} catch (err) {
						console.warn(`Index Search: Failed to read ${file.path}:`, err);
						return null;
					}
				});

			const entryResults = await Promise.all(entryPromises);
			for (const e of entryResults) {
				if (e) entries.push(e);
			}
		}

		// 3. Parse meta files
		const metaFolder = this.app.vault.getAbstractFileByPath(META_DIR);
		if (metaFolder && metaFolder.children) {
			const metaPromises = metaFolder.children
				.filter(f => f.extension === 'md' && !META_SKIP.has(f.name))
				.map(async (file) => {
					try {
						const content = await this.app.vault.read(file);
						return parseMetaFile(content, file.path);
					} catch (err) {
						console.warn(`Index Search: Failed to read ${file.path}:`, err);
						return null;
					}
				});

			const metaResults = await Promise.all(metaPromises);
			for (const e of metaResults) {
				if (e) entries.push(e);
			}
		}

		this.indexEntries = entries;
		this.isBuilding = false;

		const elapsed = Date.now() - startTime;
		new Notice(`Scripture index: ${entries.length.toLocaleString()} entries loaded (${elapsed}ms)`);
		console.log(`Index Search: Built index with ${entries.length} entries in ${elapsed}ms`);
	}

	injectStyles() {
		if (document.getElementById('index-search-styles')) return;
		this.styleEl = document.createElement('style');
		this.styleEl.id = 'index-search-styles';
		this.styleEl.textContent = STYLES;
		document.head.appendChild(this.styleEl);
	}

	onunload() {
		this.indexEntries = [];
		if (this.styleEl) {
			this.styleEl.remove();
			this.styleEl = null;
		}
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// STYLES (injected on load)
// ─────────────────────────────────────────────────────────────────────────────

// Inject CSS via style element
const STYLES = `
/* Custom preview panel alongside modal */
.index-search-preview-panel {
	position: absolute;
	top: 0;
	left: 100%;
	margin-left: 8px;
	width: 420px;
	max-height: 100%;
	overflow-y: auto;
	background: var(--background-primary);
	border: 1px solid var(--background-modifier-border);
	border-radius: var(--radius-m);
	box-shadow: var(--shadow-s);
	padding: 16px;
	font-size: var(--font-text-size);
	line-height: var(--line-height-normal);
	z-index: 1;
}

.index-search-preview-panel::-webkit-scrollbar {
	width: 4px;
}
.index-search-preview-panel::-webkit-scrollbar-thumb {
	background: var(--background-modifier-border);
	border-radius: 4px;
}

/* Ensure the modal container allows overflow for the preview panel */
.modal:has(.index-search-preview-panel) {
	overflow: visible;
}
.modal:has(.index-search-preview-panel) .modal-content {
	overflow: visible;
}

.index-search-item {
	display: flex;
	flex-direction: column;
	gap: 2px;
	padding: 4px 0;
}

.index-search-top {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
}

.index-search-term {
	font-weight: 600;
	flex: 1;
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.index-search-see {
	font-weight: 400;
	font-style: italic;
	opacity: 0.7;
	margin-left: 4px;
}

.index-search-badge {
	flex-shrink: 0;
	font-size: 11px;
	font-weight: 600;
	padding: 1px 6px;
	border-radius: 4px;
	background: var(--background-modifier-hover);
	color: var(--text-muted);
}

.index-search-badge-meta {
	background: var(--color-accent);
	color: var(--text-on-accent);
	opacity: 0.85;
}

.index-search-preview {
	font-size: 12px;
	color: var(--text-muted);
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

/* Drill-down group headers */
.index-search-group-header {
	display: flex;
	align-items: center;
	gap: 6px;
	padding: 6px 12px 4px;
	border-top: 1px solid var(--background-modifier-border);
	margin-top: 2px;
}

.index-search-group-header:first-child {
	border-top: none;
	margin-top: 0;
}

.index-search-group-name {
	font-weight: 700;
	font-size: var(--font-ui-small);
	color: var(--text-muted);
}

.index-search-group-count {
	font-size: 11px;
	color: var(--text-faint);
}

/* Drill-down reference items */
.index-search-ref {
	display: flex;
	align-items: baseline;
	gap: 8px;
	padding: 3px 0;
}

.index-search-ref-display {
	font-weight: 600;
	flex-shrink: 0;
	color: var(--text-normal);
}

.index-search-ref-bold {
	color: var(--text-accent);
}

.index-search-ref-anchor {
	font-size: 11px;
	color: var(--text-faint);
	flex-shrink: 0;
}

.index-search-ref-context {
	font-size: 12px;
	color: var(--text-muted);
	flex: 1;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

/* See-also items */
.index-search-seealso-header {
	border-top: 2px solid var(--background-modifier-border);
	margin-top: 6px;
	padding-top: 8px;
}

.index-search-seealso {
	display: flex;
	align-items: center;
	gap: 8px;
	padding: 3px 0;
}

.index-search-seealso-arrow {
	color: var(--text-accent);
	font-weight: 600;
	flex-shrink: 0;
}

.index-search-seealso-term {
	font-weight: 600;
	color: var(--text-accent);
}

/* ─── Sidebar Index Browser ─── */

.sidebar-index-view {
	padding: 0;
	display: flex;
	flex-direction: column;
	height: 100%;
}

.sib-tabs {
	display: flex;
	flex-wrap: wrap;
	gap: 2px;
	padding: 8px 8px 4px;
	border-bottom: 1px solid var(--background-modifier-border);
}

.sib-tab {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	width: 22px;
	height: 22px;
	font-size: 11px;
	font-weight: 600;
	border-radius: var(--radius-s);
	cursor: pointer;
	color: var(--text-muted);
	transition: background 0.1s;
}

.sib-tab:hover {
	background: var(--background-modifier-hover);
	color: var(--text-normal);
}

.sib-tab-active {
	background: var(--interactive-accent);
	color: var(--text-on-accent);
}

.sib-tab-active:hover {
	background: var(--interactive-accent-hover);
	color: var(--text-on-accent);
}

.sib-tab-empty {
	opacity: 0.35;
}

.sib-filter-row {
	padding: 6px 8px;
	border-bottom: 1px solid var(--background-modifier-border);
}

.sib-filter {
	width: 100%;
	padding: 4px 8px;
	border: 1px solid var(--background-modifier-border);
	border-radius: var(--radius-s);
	background: var(--background-primary);
	color: var(--text-normal);
	font-size: var(--font-ui-small);
}

.sib-filter:focus {
	border-color: var(--interactive-accent);
	outline: none;
}

.sib-drill-header {
	display: flex;
	align-items: center;
	gap: 8px;
	padding: 6px 8px;
	background: var(--background-secondary);
	border-bottom: 1px solid var(--background-modifier-border);
}

.sib-back {
	cursor: pointer;
	font-size: 16px;
	color: var(--text-accent);
	padding: 0 4px;
	border-radius: var(--radius-s);
}

.sib-back:hover {
	background: var(--background-modifier-hover);
}

.sib-drill-term {
	font-weight: 700;
	flex: 1;
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.sib-drill-count {
	font-size: var(--font-ui-small);
	color: var(--text-muted);
	flex-shrink: 0;
}

.sib-key-btn {
	font-size: 10px;
	font-weight: 700;
	padding: 1px 6px;
	border-radius: var(--radius-s);
	cursor: pointer;
	background: var(--background-modifier-hover);
	color: var(--text-muted);
	flex-shrink: 0;
}

.sib-key-btn:hover {
	background: var(--background-modifier-border);
}

.sib-key-active {
	background: var(--interactive-accent);
	color: var(--text-on-accent);
}

.sib-list {
	flex: 1;
	overflow-y: auto;
	padding: 4px 0;
}

.sib-empty {
	color: var(--text-muted);
	font-style: italic;
	padding: 16px;
	text-align: center;
}

/* Entry rows */
.sib-entry {
	display: flex;
	align-items: baseline;
	gap: 8px;
	padding: 4px 12px;
	cursor: pointer;
	transition: background 0.1s;
}

.sib-entry:hover {
	background: var(--background-modifier-hover);
}

.sib-entry-term {
	font-weight: 600;
	flex-shrink: 0;
}

.sib-entry-see {
	font-size: 12px;
	font-style: italic;
	color: var(--text-muted);
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.sib-entry-preview {
	font-size: 12px;
	color: var(--text-faint);
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

/* Drill-down group headers */
.sib-group-header {
	display: flex;
	align-items: center;
	gap: 6px;
	padding: 8px 12px 4px;
	border-top: 1px solid var(--background-modifier-border);
	margin-top: 2px;
}

.sib-group-header:first-child {
	border-top: none;
	margin-top: 0;
}

.sib-group-name {
	font-weight: 700;
	font-size: var(--font-ui-small);
	color: var(--text-muted);
}

.sib-group-count {
	font-size: 11px;
	color: var(--text-faint);
}

/* Reference rows */
.sib-ref {
	display: flex;
	align-items: baseline;
	gap: 8px;
	padding: 3px 12px;
	cursor: pointer;
	transition: background 0.1s;
}

.sib-ref:hover {
	background: var(--background-modifier-hover);
}

.sib-ref-display {
	font-weight: 600;
	flex-shrink: 0;
}

.sib-ref-bold {
	color: var(--text-accent);
}

.sib-ref-anchor {
	font-size: 11px;
	color: var(--text-faint);
	flex-shrink: 0;
}

.sib-ref-context {
	font-size: 12px;
	color: var(--text-muted);
	flex: 1;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

/* See-also in sidebar */
.sib-seealso-header {
	border-top: 2px solid var(--background-modifier-border);
	margin-top: 6px;
	padding-top: 8px;
}

.sib-seealso {
	display: flex;
	align-items: center;
	gap: 8px;
	padding: 4px 12px;
	cursor: pointer;
	transition: background 0.1s;
}

.sib-seealso:hover {
	background: var(--background-modifier-hover);
}

.sib-seealso-arrow {
	color: var(--text-accent);
	font-weight: 600;
}

.sib-seealso-term {
	font-weight: 600;
	color: var(--text-accent);
}
`;

module.exports = IndexSearchPlugin;
