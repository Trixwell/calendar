import {
    ChangeDetectionStrategy,
    ChangeDetectorRef,
    Component,
    effect,
    inject,
    input,
    OnDestroy,
    output,
} from '@angular/core';
import {DatePipe} from '@angular/common';
import {MatButtonModule} from '@angular/material/button';
import {CalendarLocale} from '../../../../../i18n/calendar-locale';
import {clampToRange, dateFromY, isPastDate, quantizeNearestY, quantizeTapY} from '../../../../../util/util';

@Component({
    selector: 'app-mobile-range-selection',
    imports: [DatePipe, MatButtonModule],
    templateUrl: './mobile-range-selection.component.html',
    styleUrl: './mobile-range-selection.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MobileRangeSelectionComponent implements OnDestroy {
    day = input.required<Date>();
    hourHeight = input.required<number>();
    startHour = input.required<number>();
    endHour = input.required<number>();
    selectableStartHour = input<number | null>(null);
    selectableEndHour = input<number | null>(null);
    isDragging = input.required<boolean>();
    activeDay = input<Date | null>(null);

    protected readonly locale = inject(CalendarLocale);
    protected readonly labels = this.locale.labels;

    rangeSelected = output<{ start: Date; end: Date }>();
    selectionOpened = output<Date>();
    selectionClosed = output<void>();

    mobileSelectionActive = false;
    isSelecting = false;

    selectionTop = 0;
    selectionHeight = 0;
    selectionStart!: Date;
    selectionEnd!: Date;

    private touchStartX = 0;
    private touchStartY = 0;
    private touchMoved = false;
    private touchOnEmptySlot = false;
    private startY = 0;
    private containerEl!: HTMLElement;

    private readonly EMPTY_SLOT_SELECTOR = '.cell';
    private readonly TAP_MOVE_THRESHOLD = 10;
    private readonly DEFAULT_RANGE_MS = 60 * 60 * 1000;

    /** One 15-minute step. */
    private get minBoxHeight(): number {
        return this.hourHeight() / 4;
    }

    /**
     * Vertical bounds (px) of the grid, not of the working hours.
     *
     * These clamp where a tap may land, so pinning them to the working day meant every
     * tap before the first working hour collapsed onto it — tap 01:00, 05:00 or 08:00 on
     * a 09:00 start and all three reported 09:00. A master books outside their own hours
     * often enough that the app offers "all slots" and a conflict override for it; the
     * working band is already shaded, which is the right way to say "this is unusual".
     */
    private get minY(): number {
        return 0;
    }

    private get maxY(): number {
        return (this.endHour() - this.startHour()) * this.hourHeight();
    }

    private readonly boundBoxTouchMove = this.onBoxTouchMove.bind(this);
    private readonly boundBoxTouchEnd = this.onBoxTouchEnd.bind(this);

    constructor(private readonly cdr: ChangeDetectorRef) {
        effect(() => {
            const activeDay = this.activeDay();
            const day = this.day();

            if (!this.mobileSelectionActive || !activeDay) {
                return;
            }
            if (activeDay.getTime() !== day.getTime()) {
                this.cancelMobileSelection();
            }
        });
    }

    onCellTouchStart(e: TouchEvent): void {
        // A second finger means a pinch, not a slot tap.
        if (e.touches.length > 1) {
            this.touchOnEmptySlot = false;
            return;
        }

        if (this.isDragging()) {
            return;
        }

        this.touchOnEmptySlot = this.isEmptySlotTarget(e.target);
        if (!this.touchOnEmptySlot) {
            return;
        }

        const touch = e.touches[0];
        this.touchStartX = touch.clientX;
        this.touchStartY = touch.clientY;
        this.touchMoved = false;

        this.containerEl = e.currentTarget as HTMLElement;
    }

    onCellTouchMove(e: TouchEvent): void {
        if (this.isDragging() || !this.touchOnEmptySlot) {
            return;
        }

        const touch = e.touches[0];
        const dx = Math.abs(touch.clientX - this.touchStartX);
        const dy = Math.abs(touch.clientY - this.touchStartY);

        if (dx > this.TAP_MOVE_THRESHOLD || dy > this.TAP_MOVE_THRESHOLD) {
            this.touchMoved = true;
        }
    }

    onCellTouchEnd(e: TouchEvent): void {
        if (this.isDragging() || !this.touchOnEmptySlot) {
            this.touchOnEmptySlot = false;
            return;
        }

        this.touchOnEmptySlot = false;

        if (this.touchMoved) {
            this.touchMoved = false;
            return;
        }

        if (this.mobileSelectionActive || this.activeDay()) {
            this.cancelMobileSelection();
            return;
        }

        if (this.openMobileSelection(e.changedTouches[0].clientY) && e.cancelable) {
            e.preventDefault();
        }
    }

    /**
     * Range selection may only start on an empty hour cell — a tap that lands on an
     * event (or any other overlay projected into the day column) belongs to that element.
     */
    private isEmptySlotTarget(target: EventTarget | null): boolean {
        return target instanceof Element && !!target.closest(this.EMPTY_SLOT_SELECTOR);
    }

    private openMobileSelection(clientY: number): boolean {
        const day = this.day();
        if (isPastDate(day)) return false;

        const containerRect = this.containerEl.getBoundingClientRect();
        const rawY = Math.max(this.minY, Math.min(this.maxY, clientY - containerRect.top));
        // Clamped again after snapping: unlike flooring, the hour magnet can pull the
        // value back out of the band rawY was clamped into (a 9:30 work start, say).
        const top = Math.max(
            this.minY,
            Math.min(quantizeTapY(rawY, this.hourHeight()), this.maxY - this.minBoxHeight),
        );
        this.startY = top;

        const defaultHeight = (this.DEFAULT_RANGE_MS / (60 * 60 * 1000)) * this.hourHeight();
        const height = Math.min(defaultHeight, this.maxY - top);

        this.selectionTop = top;
        this.selectionHeight = height;

        this.selectionStart = dateFromY(day, top, this.startHour(), this.endHour(), this.hourHeight());
        this.selectionEnd = dateFromY(day, top + height, this.startHour(), this.endHour(), this.hourHeight());

        this.mobileSelectionActive = true;
        this.selectionOpened.emit(day);
        this.cdr.markForCheck();
        return true;
    }

    onBoxTouchStart(e: TouchEvent): void {
        e.preventDefault();
        e.stopPropagation();
        this.isSelecting = true;

        document.addEventListener('touchmove', this.boundBoxTouchMove, {passive: false});
        document.addEventListener('touchend', this.boundBoxTouchEnd);
    }

    private onBoxTouchMove(e: TouchEvent): void {
        if (!this.isSelecting) return;
        e.preventDefault();
        e.stopPropagation();

        const day = this.day();
        const touch = e.touches[0];
        const containerRect = this.containerEl.getBoundingClientRect();
        const rawY = Math.max(this.minY, Math.min(this.maxY, touch.clientY - containerRect.top));
        const endY = Math.max(this.minY, Math.min(quantizeNearestY(rawY, this.hourHeight()), this.maxY));

        let topY = this.startY;
        let height = endY - this.startY;
        if (height < 0) {
            topY = endY;
            height = -height;
        }

        height = Math.max(this.minBoxHeight, height);
        if (topY + height > this.maxY) {
            topY = Math.max(this.minY, this.maxY - height);
        }

        this.selectionTop = topY;
        this.selectionHeight = height;

        this.selectionStart = dateFromY(day, topY, this.startHour(), this.endHour(), this.hourHeight());
        this.selectionEnd = dateFromY(day, topY + height, this.startHour(), this.endHour(), this.hourHeight());
        this.cdr.markForCheck();
    }

    protected onBoxTouchEnd(): void {
        if (!this.isSelecting) return;

        document.removeEventListener('touchmove', this.boundBoxTouchMove);
        document.removeEventListener('touchend', this.boundBoxTouchEnd);

        this.isSelecting = false;
        this.cdr.markForCheck();
    }

    confirmMobileSelection(): void {
        // Grid bounds, not working hours — see minY. The box the master dragged is what
        // gets confirmed; clamping it here would move the slot out from under them at
        // the last moment.
        const [start, end] = clampToRange(
            this.day(),
            this.selectionStart,
            this.selectionEnd,
            this.startHour(),
            this.endHour(),
        );
        this.rangeSelected.emit({start, end});

        this.cancelMobileSelection();
    }

    cancelMobileSelection(): void {
        document.removeEventListener('touchmove', this.boundBoxTouchMove);
        document.removeEventListener('touchend', this.boundBoxTouchEnd);

        const wasActive = this.mobileSelectionActive;
        this.mobileSelectionActive = false;
        this.isSelecting = false;
        this.cdr.markForCheck();

        if (wasActive) {
            this.selectionClosed.emit();
        }
    }

    ngOnDestroy(): void {
        document.removeEventListener('touchmove', this.boundBoxTouchMove);
        document.removeEventListener('touchend', this.boundBoxTouchEnd);
    }
}
