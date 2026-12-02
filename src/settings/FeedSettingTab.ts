import { App, Notice, PluginSettingTab, Setting } from 'obsidian';
import type FeedPlugin from '../main';
import { DEFAULT_SAVED_ARTICLE_TEMPLATE, ViewMode } from '../types';
import { FolderSuggest } from './FolderSuggest';

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export class FeedSettingTab extends PluginSettingTab {
	plugin: FeedPlugin;

	constructor(app: App, plugin: FeedPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		const settings = this.plugin.store.getSettings();
		const syncedSize = this.plugin.store.estimateSyncedSizeBytes();
		const localStats = this.plugin.store.estimateLocalCacheStats();

		new Setting(containerEl).setName('Obsidian Sync').setHeading();

		const syncCallout = containerEl.createDiv({ cls: 'feed-settings-callout' });
		syncCallout.createEl('strong', { text: 'Hybrid sync (data.json + local IndexedDB cache): ' });
		syncCallout.appendText(
			'Your subscriptions, folders, read/starred/saved states, and starred/saved articles sync across devices via a compact '
		);
		syncCallout.createEl('code', { text: 'data.json', cls: 'feed-settings-code' });
		syncCallout.appendText(
			' file, while regular fetched article bodies are cached locally per device in IndexedDB to stay well below Obsidian Sync limits. Make sure '
		);
		syncCallout.createEl('strong', {
			text: 'Settings -> Sync -> Vault configuration -> Installed community plugins',
		});
		syncCallout.appendText(' is enabled on each device.');
		syncCallout.createEl('br');
		syncCallout.createEl('span', {
			text: `Synced data.json: ${formatBytes(syncedSize)}  ·  Local cache (this device): ${localStats.count} article${localStats.count === 1 ? '' : 's'} (${formatBytes(localStats.bytes)})`,
			cls: 'feed-settings-meta',
		});
		const audioMetaSpan = syncCallout.createEl('span', {
			text: '',
			cls: 'feed-settings-meta',
		});

		new Setting(containerEl).setName('Fetching & reading').setHeading();

		new Setting(containerEl)
			.setName('Auto-refresh interval')
			.setDesc('How often Feed checks your subscriptions in the background.')
			.addDropdown((dropdown) => {
				dropdown
					.addOption('0', 'Manual only')
					.addOption('15', 'Every 15 minutes')
					.addOption('30', 'Every 30 minutes')
					.addOption('60', 'Every hour')
					.addOption('120', 'Every 2 hours')
					.addOption('360', 'Every 6 hours')
					.setValue(String(settings.refreshIntervalMinutes))
					.onChange(async (value) => {
						const mins = parseInt(value, 10) || 0;
						await this.plugin.store.updateSettings({ refreshIntervalMinutes: mins });
						this.plugin.setupAutoRefreshTimer();
					});
			});

		new Setting(containerEl)
			.setName('Refresh feeds on startup')
			.setDesc('Automatically fetch new articles shortly after Obsidian opens.')
			.addToggle((toggle) => {
				toggle.setValue(settings.refreshOnStartup).onChange(async (value) => {
					await this.plugin.store.updateSettings({ refreshOnStartup: value });
				});
			});

		new Setting(containerEl)
			.setName('Max articles kept per feed')
			.setDesc(
				'Caps unstarred articles cached locally per feed on this device. Starred and saved articles are always preserved and synced.'
			)
			.addSlider((slider) => {
				slider
					.setLimits(10, 150, 10)
					.setValue(settings.maxArticlesPerFeed)
					.setDynamicTooltip()
					.onChange(async (value) => {
						await this.plugin.store.updateSettings({ maxArticlesPerFeed: value });
					});
			});

		new Setting(containerEl)
			.setName('Mark article as read when opened')
			.setDesc('Automatically mark an article read when opening it in the reader view.')
			.addToggle((toggle) => {
				toggle.setValue(settings.markReadOnOpen).onChange(async (value) => {
					await this.plugin.store.updateSettings({ markReadOnOpen: value });
				});
			});

		new Setting(containerEl)
			.setName('Default layout')
			.setDesc('Choose between the Shelf-style visual card grid or a compact article list.')
			.addDropdown((dropdown) => {
				dropdown
					.addOption('cards', 'Cards (Shelf style)')
					.addOption('list', 'Compact list')
					.setValue(settings.defaultViewMode)
					.onChange(async (value) => {
						await this.plugin.store.updateSettings({ defaultViewMode: value as ViewMode });
					});
			});

		new Setting(containerEl).setName('Text-to-speech').setHeading();

		const enableAiVoices = settings.enableAiVoices ?? true;

		new Setting(containerEl)
			.setName('Enable AI voices (Gemini)')
			.setDesc(
				'Use Google Gemini AI voices in the article reader. Turn off to stick to built-in system voices without removing your saved API key.'
			)
			.addToggle((toggle) => {
				toggle.setValue(enableAiVoices).onChange(async (value) => {
					await this.plugin.store.updateSettings({ enableAiVoices: value });
					this.display();
				});
			});

		if (enableAiVoices) {
			new Setting(containerEl)
				.setName('Gemini API key')
				.setDesc(
					'Optional Google AI Studio API key to enable natural Gemini voices in the reader on Android, iOS, and desktop. Choose your voice directly in the audio player.'
				)
				.addText((text) => {
					text.inputEl.type = 'password';
					text
						.setPlaceholder('Enter your Gemini API key')
						.setValue(settings.geminiApiKey || '')
						.onChange(async (value) => {
							await this.plugin.store.updateSettings({ geminiApiKey: value.trim() });
						});
				});

			new Setting(containerEl)
				.setName('Gemini TTS model')
				.setDesc('Model used when a Gemini voice is selected in the article reader.')
				.addDropdown((dropdown) => {
					dropdown
						.addOption('gemini-2.5-flash-preview-tts', 'Gemini 2.5 Flash TTS (faster, lower cost)')
						.addOption('gemini-2.5-pro-preview-tts', 'Gemini 2.5 Pro TTS (higher expressiveness)')
						.setValue(settings.geminiTtsModel || 'gemini-2.5-flash-preview-tts')
						.onChange(async (value) => {
							await this.plugin.store.updateSettings({ geminiTtsModel: value });
						});
				});

			new Setting(containerEl)
				.setName('Brisk pace (lower cost)')
				.setDesc(
					'Ask Gemini voices to speak briskly with tighter pauses, reducing generated audio length and API cost by ~20–30% while remaining natural at 1×–2× playback speed.'
				)
				.addToggle((toggle) => {
					toggle.setValue(settings.geminiBriskPace ?? true).onChange(async (value) => {
						await this.plugin.store.updateSettings({ geminiBriskPace: value });
					});
				});
		}

		new Setting(containerEl).setName('Saving articles to vault').setHeading();

		new Setting(containerEl)
			.setName('Saved articles folder')
			.setDesc('Where Markdown notes created from saved articles will be placed.')
			.addSearch((search) => {
				new FolderSuggest(this.app, search.inputEl);
				search
					.setPlaceholder('Feed/Saved')
					.setValue(settings.savedArticlesFolder)
					.onChange(async (value) => {
						await this.plugin.store.updateSettings({ savedArticlesFolder: value });
					});
			});

		new Setting(containerEl)
			.setName('Open note after saving')
			.setDesc('Open the newly created Markdown note in an adjacent pane after saving.')
			.addToggle((toggle) => {
				toggle.setValue(settings.openSavedNote).onChange(async (value) => {
					await this.plugin.store.updateSettings({ openSavedNote: value });
				});
			});

		const createVarsDesc = (desc: string, vars: string[]) => {
			const frag = createFragment();
			frag.appendText(desc);
			frag.createEl('br');
			frag.createEl('br');
			frag.createEl('strong', { text: 'Available variables: ' });
			vars.forEach((v) => {
				frag.createEl('code', { text: `{{${v}}}`, cls: 'feed-settings-code' });
			});
			return frag;
		};

		const templateSetting = new Setting(containerEl)
			.setName('Saved article template')
			.setDesc(
				createVarsDesc('Markdown template used when saving an article into your vault.', [
					'title',
					'link',
					'feedTitle',
					'author',
					'publishedAt',
					'savedAt',
					'folder',
					'tags',
					'summary',
					'content',
				])
			)
			.addTextArea((text) => {
				text
					.setValue(settings.savedArticleTemplate)
					.onChange(async (value) => {
						await this.plugin.store.updateSettings({ savedArticleTemplate: value });
					});
				text.inputEl.classList.add('feed-textarea');
			});
		templateSetting.settingEl.classList.add('feed-setting-block');

		new Setting(containerEl)
			.setName('Reset template to default')
			.setDesc('Restore the default saved article Markdown template.')
			.addButton((btn) => {
				btn.setButtonText('Reset template').onClick(async () => {
					await this.plugin.store.updateSettings({
						savedArticleTemplate: DEFAULT_SAVED_ARTICLE_TEMPLATE,
					});
					new Notice('Saved article template reset to default.');
					this.display();
				});
			});

		new Setting(containerEl).setName('OPML & maintenance').setHeading();

		new Setting(containerEl)
			.setName('Export subscriptions (OPML)')
			.setDesc('Download all your folders and RSS subscriptions as an OPML 2.0 file.')
			.addButton((btn) => {
				btn.setButtonText('Export OPML').onClick(() => {
					this.plugin.exportOpmlFile();
				});
			});

		new Setting(containerEl)
			.setName('Clear old read articles')
			.setDesc(
				'Remove unstarred, unsaved read articles from this device’s local cache. Read history stays synced so they remain marked read.'
			)
			.addButton((btn) => {
				btn
					.setButtonText('Clear read articles')
					.setWarning()
					.onClick(async () => {
						const removed = await this.plugin.store.clearOldReadArticles();
						new Notice(`Cleared ${removed} read article${removed === 1 ? '' : 's'} from local cache.`);
						this.display();
					});
			});

		const audioCacheSetting = new Setting(containerEl)
			.setName('Clear local audio cache')
			.setDesc(
				'Remove locally cached Gemini TTS audio sections on this device. Cached audio lets you replay articles without additional API cost and is never synced.'
			)
			.addButton((btn) => {
				btn
					.setButtonText('Clear audio cache')
					.setWarning()
					.onClick(async () => {
						const removed = await this.plugin.store.clearTtsAudioCache();
						new Notice(
							`Cleared ${removed} cached audio section${removed === 1 ? '' : 's'} from local storage.`
						);
						this.display();
					});
			});

		void this.plugin.store.getTtsAudioCacheStats().then((audioStats) => {
			if (!containerEl.isConnected) return;
			const summary = `${audioStats.count} section${audioStats.count === 1 ? '' : 's'} (${formatBytes(audioStats.bytes)})`;
			audioMetaSpan.setText(`  ·  Audio cache: ${summary}`);
			audioCacheSetting.setDesc(
				`Remove locally cached Gemini TTS audio sections on this device (currently ${summary}). Cached audio lets you replay articles at zero API cost and is never synced.`
			);
		});

		new Setting(containerEl)
			.setName('Clear local article cache')
			.setDesc(
				'Wipe all locally cached unstarred articles on this device without affecting subscriptions, folders, starred/saved articles, or read history.'
			)
			.addButton((btn) => {
				btn
					.setButtonText('Clear local cache')
					.setWarning()
					.onClick(async () => {
						const removed = await this.plugin.store.clearLocalCache();
						new Notice(`Cleared ${removed} cached article${removed === 1 ? '' : 's'}. Refresh feeds to re-fetch.`);
						this.display();
					});
			});
	}
}
