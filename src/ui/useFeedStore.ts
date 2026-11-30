import * as React from 'react';
import type FeedPlugin from '../main';
import { FeedPluginData } from '../types';

export function useFeedStore(plugin: FeedPlugin): FeedPluginData {
	const [, setVersion] = React.useState(0);

	React.useEffect(() => {
		return plugin.store.subscribe(() => {
			setVersion((v) => v + 1);
		});
	}, [plugin]);

	return plugin.store.getData();
}

export function formatRelativeTime(epochMs: number): string {
	if (!epochMs) return '';
	const diff = Date.now() - epochMs;
	const abs = Math.abs(diff);
	const minute = 60 * 1000;
	const hour = 60 * minute;
	const day = 24 * hour;

	if (abs < minute) return 'just now';
	if (abs < hour) return `${Math.floor(abs / minute)}m ago`;
	if (abs < day) return `${Math.floor(abs / hour)}h ago`;
	if (abs < 7 * day) return `${Math.floor(abs / day)}d ago`;

	try {
		return new Date(epochMs).toLocaleDateString(undefined, {
			month: 'short',
			day: 'numeric',
			year: new Date(epochMs).getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined,
		});
	} catch {
		return '';
	}
}
