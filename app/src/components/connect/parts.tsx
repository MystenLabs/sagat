// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { type ReactNode } from 'react';

import { content } from '@/content';
import { originLabel } from '@/lib/connect';

const COPY = content.connect;

/**
 * Who asks, and for what: the app's origin in the title, which the window
 * answers only to, and under it what the app calls itself, which is only
 * its word.
 */
export function RequestHeading({
	title,
	origin,
	appName,
	children,
}: {
	title: (origin: string) => string;
	origin: string;
	appName: string;
	children?: ReactNode;
}) {
	return (
		<div className="flex flex-col gap-1.5">
			<h1
				className="text-20 font-medium break-words"
				data-testid="connect-title"
				data-origin={origin}
			>
				{title(originLabel(origin))}
			</h1>
			{children}
			{appName && (
				<p
					className="text-13 break-words text-muted-foreground"
					data-testid="connect-app-name"
				>
					{COPY.appName(appName)}
				</p>
			)}
		</div>
	);
}
