// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	closestCenter,
	DndContext,
	KeyboardSensor,
	PointerSensor,
	useSensor,
	useSensors,
	type DragEndEvent,
} from '@dnd-kit/core';
import {
	arrayMove,
	SortableContext,
	sortableKeyboardCoordinates,
	verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { ArrowLeft, Info, Plus } from 'lucide-react';
import { type ReactNode } from 'react';

import { SegmentBar } from '@/components/multisig/SegmentBar';
import {
	Button,
	disabledButton,
} from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from '@/components/ui/tooltip';
import {
	Notice,
	SectionHeading,
	StepFooter,
} from '@/components/wizard/parts';
import { content } from '@/content';
import { CONFIG } from '@/lib/constants';
import {
	thresholdBar,
	type SignerDraft,
	type SignersCheck,
} from '@/lib/create-multisig';
import { cn } from '@/lib/utils';

import { NumberStepper } from './parts';
import { SignerRow } from './SignerRow';

const FIELDS = content.common.fields;
const COPY = content.createMultisig;

/** Step 2: who signs, with what weight, and how much it takes. */
export function SignersStep({
	signers,
	check,
	threshold,
	maxThreshold,
	focusId,
	onSignersChange,
	onAddSigner,
	onThresholdChange,
	onSearchAgain,
	onBack,
	onContinue,
	onCancel,
}: {
	signers: SignerDraft[];
	check: SignersCheck;
	threshold: number;
	/** Every row's weight, complete or not. */
	maxThreshold: number;
	/** A row just added, whose name field takes focus. */
	focusId: string | null;
	onSignersChange: (signers: SignerDraft[]) => void;
	onAddSigner: () => void;
	onThresholdChange: (threshold: number) => void;
	/** Looks a no-key address up again. */
	onSearchAgain: (address: string) => void;
	onBack: () => void;
	onContinue: () => void;
	onCancel: () => void;
}) {
	return (
		<div
			className="flex flex-col gap-7 p-5 md:p-7"
			data-testid="create-signers-step"
		>
			<section className="flex flex-col gap-3.5">
				<div className="flex items-start justify-between gap-4">
					<SectionHeading
						title={COPY.signersStep.title}
						description={COPY.signersStep.description}
					/>
					<span
						className="shrink-0 text-12 text-muted-foreground"
						data-testid="create-signer-count"
					>
						{COPY.signersStep.count(
							signers.length,
							CONFIG.MAX_MEMBERS,
						)}
					</span>
				</div>

				<SignerList
					signers={signers}
					onChange={onSignersChange}
				>
					{signers.map((signer, index) => (
						<SignerRow
							key={signer.id}
							signer={signer}
							check={check.signers[index]}
							index={index}
							autoFocus={signer.id === focusId}
							onChange={(changes) =>
								onSignersChange(
									signers.map((s) =>
										s.id === signer.id
											? { ...s, ...changes }
											: s,
									),
								)
							}
							onRemove={() =>
								onSignersChange(
									signers.filter((s) => s.id !== signer.id),
								)
							}
							onSearchAgain={onSearchAgain}
						/>
					))}
				</SignerList>

				<div className="flex flex-col items-start gap-3 @xl/card:flex-row @xl/card:items-center @xl/card:justify-between">
					<AddSignerButton
						atMax={signers.length >= CONFIG.MAX_MEMBERS}
						onClick={onAddSigner}
						testId="create-add-signer"
					/>
					{signers.length > 1 && (
						<p className="flex items-start gap-1.5 text-12 text-muted-foreground">
							<Info className="mt-0.5 size-3 shrink-0" />
							{COPY.signersStep.orderNote}
						</p>
					)}
				</div>
			</section>

			<Separator />

			<ThresholdSection
				threshold={threshold}
				totalWeight={check.totalWeight}
				shownWeight={check.shownWeight}
				incompleteWeight={check.incompleteWeight}
				max={maxThreshold}
				onChange={onThresholdChange}
				testId="create"
				tooFewSigners={check.tooFewSigners}
				warning={check.warning}
			/>

			<Separator />

			<StepFooter
				testId="create"
				onCancel={onCancel}
				back={
					<Button
						type="button"
						variant="ghost"
						onClick={onBack}
						data-testid="create-back"
					>
						<ArrowLeft />
						{content.common.actions.back}
					</Button>
				}
				note={check.blockedMessage}
				noteTestId="create-blocked-reason"
				primary={
					<Button
						type="button"
						disabled={!check.canContinue}
						onClick={onContinue}
						className={cn(
							disabledButton,
							'w-full sm:w-auto',
						)}
						data-testid="create-continue"
					>
						{content.common.actions.continue}
					</Button>
				}
			/>
		</div>
	);
}

/** Add signer, with why it's disabled at the maximum. */
export function AddSignerButton({
	atMax,
	onClick,
	testId,
}: {
	atMax: boolean;
	onClick: () => void;
	testId: string;
}) {
	return (
		<AtMaxTooltip atMax={atMax}>
			<Button
				type="button"
				variant="outline"
				className={cn('h-9.5', atMax && disabledButton)}
				disabled={atMax}
				onClick={onClick}
				data-testid={testId}
			>
				<Plus />
				{content.common.actions.addSigner}
			</Button>
		</AtMaxTooltip>
	);
}

/** Why `children` is disabled at the maximum number of signers. */
export function AtMaxTooltip({
	atMax,
	children,
}: {
	atMax: boolean;
	children: ReactNode;
}) {
	// A disabled button takes no pointer, so a wrapper holds the tooltip.
	return atMax ? (
		<Tooltip>
			<TooltipTrigger
				render={<span className="inline-flex" />}
			>
				{children}
			</TooltipTrigger>
			<TooltipContent>
				{content.common.maxSigners(CONFIG.MAX_MEMBERS)}
			</TooltipContent>
		</Tooltip>
	) : (
		children
	);
}

/** The threshold: stepper, total weight, bar, and a notice under it. */
export function ThresholdSection({
	threshold,
	totalWeight,
	shownWeight,
	incompleteWeight,
	max,
	onChange,
	testId,
	currently,
	tooFewSigners,
	error,
	warning,
}: {
	threshold: number;
	totalWeight: number;
	/** The total the row shows, incomplete signers included. */
	shownWeight: number;
	/** Weight of incomplete signers: in the shown total, not in the bar. */
	incompleteWeight: number;
	max: number;
	onChange: (threshold: number) => void;
	/** Prefix of the stepper's, the total weight's and the notices' test ids. */
	testId: string;
	/** After the total weight. */
	currently?: ReactNode;
	tooFewSigners: boolean;
	/** Blocks the step; shown over the warning. */
	error?: string | null;
	warning: string | null;
}) {
	return (
		<section className="flex flex-col gap-3.5">
			<SectionHeading
				title={COPY.signersStep.thresholdTitle}
				description={COPY.signersStep.thresholdDescription}
			/>
			<div
				className={cn(
					'flex items-center gap-4',
					// Change signers' row wraps whole phrases on phones.
					currently !== undefined && 'flex-wrap gap-y-1',
				)}
			>
				<NumberStepper
					value={threshold}
					min={1}
					max={max}
					onChange={onChange}
					label={FIELDS.threshold}
					size="lg"
					testId={`${testId}-threshold`}
				/>
				<span
					className="text-16 text-foreground-secondary"
					data-testid={`${testId}-total-weight`}
				>
					{COPY.signersStep.ofTotalWeight(
						shownWeight,
						incompleteWeight,
					)}
				</span>
				{currently}
			</div>
			<div className="flex flex-col gap-1.5">
				<ThresholdBar
					threshold={threshold}
					totalWeight={totalWeight}
					error={!!error}
				/>
				{tooFewSigners ? (
					<Notice
						tone="warning"
						className="mt-2"
						testId={`${testId}-too-few`}
					>
						{COPY.tooFewSigners}
					</Notice>
				) : error ? (
					<Notice
						tone="error"
						className="mt-2"
						testId={`${testId}-threshold-error`}
					>
						{error}
					</Notice>
				) : (
					warning && (
						<Notice
							tone="warning"
							className="mt-2"
							testId={`${testId}-threshold-warning`}
						>
							{warning}
						</Notice>
					)
				)}
			</div>
		</section>
	);
}

/** The column labels over draggable signer rows (`children`). */
export function SignerList<S extends { id: string }>({
	signers,
	onChange,
	children,
}: {
	signers: S[];
	onChange: (signers: S[]) => void;
	children: ReactNode;
}) {
	const sensors = useSensors(
		useSensor(PointerSensor),
		useSensor(KeyboardSensor, {
			coordinateGetter: sortableKeyboardCoordinates,
		}),
	);
	const handleDragEnd = ({
		active,
		over,
	}: DragEndEvent) => {
		if (!over || active.id === over.id) return;
		const from = signers.findIndex(
			(s) => s.id === active.id,
		);
		const to = signers.findIndex((s) => s.id === over.id);
		onChange(arrayMove(signers, from, to));
	};

	return (
		<div className="flex flex-col gap-2">
			{/* Mirrors a signer row (its border, padding, gaps and
			    columns) so the labels line up with the fields. */}
			<div
				aria-hidden
				className="hidden gap-2.5 rounded-md border border-transparent bg-muted px-3 py-1.5 text-12 text-muted-foreground @xl/card:flex"
			>
				<span className="w-9 shrink-0 pl-1">#</span>
				<span className="min-w-25 flex-1">
					{FIELDS.signer}
				</span>
				<span className="min-w-0 flex-2 indent-3">
					{FIELDS.publicKey}
				</span>
				{/* The small stepper's width, then the remove button's. */}
				<span className="w-24 shrink-0">
					{FIELDS.weight}
				</span>
				<span className="w-4.5 shrink-0" />
			</div>
			<DndContext
				sensors={sensors}
				collisionDetection={closestCenter}
				onDragEnd={handleDragEnd}
			>
				<SortableContext
					items={signers.map((s) => s.id)}
					strategy={verticalListSortingStrategy}
				>
					{children}
				</SortableContext>
			</DndContext>
		</div>
	);
}

function ThresholdBar({
	threshold,
	totalWeight,
	error,
}: {
	threshold: number;
	totalWeight: number;
	error?: boolean;
}) {
	return (
		// The threshold field and "of N total weight" already say this.
		<SegmentBar
			layout={thresholdBar(threshold, totalWeight)}
			error={error}
		/>
	);
}
