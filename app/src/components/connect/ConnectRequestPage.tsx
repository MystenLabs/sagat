// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useState } from 'react';

import { content } from '@/content';
import {
	answerApp,
	isAnswered,
	openedRequest,
} from '@/lib/connect-request';

import { ConnectStep } from './ConnectStep';
import { Problem } from './ConnectWindow';
import { ProposeStep } from './ProposeStep';

const COPY = content.connect;

/** Turns the request down, with a reason the app shows when given. */
export type Decline = (reason?: string) => void;

/**
 * The request an app opened the window with, once the viewer is signed
 * in: connect a pod, or propose a transaction. `ConnectWindow` has
 * already handled a window with nothing to answer.
 */
export function ConnectRequestPage() {
	// The app has its answer and the window is still open, or came back
	// here from the proposal's page.
	const [done, setDone] = useState(isAnswered);
	const opened =
		'problem' in openedRequest ? null : openedRequest;
	const channel = opened?.channel;

	const decline = useCallback<Decline>(
		(reason) => {
			if (!channel) return;
			answerApp(channel, { type: 'reject', reason });
			window.close();
			setDone(true);
		},
		[channel],
	);

	if (!opened || opened.request.kind === 'unsupported')
		return null;
	if (done)
		return <Problem {...COPY.done} testId="connect-done" />;

	const { request } = opened;
	return request.kind === 'connect' ? (
		<ConnectStep
			request={request}
			channel={opened.channel}
			onDecline={decline}
			onDone={() => setDone(true)}
		/>
	) : (
		<ProposeStep
			request={request}
			channel={opened.channel}
			onDecline={decline}
		/>
	);
}
