import {
    ChangeDetectionStrategy,
    Component,
    DestroyRef,
    ElementRef,
    afterNextRender,
    computed,
    inject,
    input,
    linkedSignal,
    model,
    viewChild,
} from '@angular/core';
import {DatePipe} from '@angular/common';
import {addDays, differenceInCalendarDays, eachDayOfInterval, startOfDay} from 'date-fns';
import {MasterTask} from '../../entity';
import {LoadPercentComponent} from './load-percent/load-percent.component';
import {hasRecord as hasRecordUtil} from '../../../../util/util';
import {CalendarLocale} from '../../../../i18n/calendar-locale';

const VISIBLE_DAYS = 7;

/** The track rests on the middle page so there is always a week to swipe into either way. */
const PAGE_OFFSETS = [-VISIBLE_DAYS, 0, VISIBLE_DAYS];
const PAGE_SLOTS = ['previous', 'current', 'next'];
const CENTER_PAGE = 1;
const SETTLE_DELAY_MS = 120;
/** Horizontal travel past which a press is a swipe, not a tap on a day. */
const SWIPE_SLOP_PX = 8;

interface SliderPage {
    /**
     * Position in the track, not the date: tracking by date makes Angular move and replace
     * page nodes on every shift, which resets the track's scroll offset and reads back as
     * a swipe. Only the content behind a page changes.
     */
    slot: string;
    days: Date[];
}

@Component({
    selector: 'app-calendar-day-slider',
    imports: [
        DatePipe,
        LoadPercentComponent,
    ],
    templateUrl: './calendar-day-slider.component.html',
    styleUrl: './calendar-day-slider.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CalendarDaySliderComponent {
    protected readonly locale = inject(CalendarLocale);
    protected readonly labels = this.locale.labels;
    private readonly destroyRef = inject(DestroyRef);
    private readonly track = viewChild<ElementRef<HTMLElement>>('track');
    private settleTimer: ReturnType<typeof setTimeout> | null = null;
    private pressStartX = 0;
    private swiped = false;

    day = model.required<Date>();
    taskList = input<MasterTask[]>([]);

    private readonly anchor = linkedSignal<Date, Date>({
        source: () => startOfDay(this.day()),
        computation: (selected, previous) => {
            if (!previous) {
                return selected;
            }

            const offset = differenceInCalendarDays(selected, previous.value);

            return offset >= 0 && offset < VISIBLE_DAYS ? previous.value : selected;
        },
    });

    protected readonly pages = computed<SliderPage[]>(() => {
        const start = this.anchor();

        return PAGE_OFFSETS.map((offset, index) => ({
            slot: PAGE_SLOTS[index],
            days: eachDayOfInterval({
                start: addDays(start, offset),
                end: addDays(start, offset + VISIBLE_DAYS - 1),
            }),
        }));
    });

    constructor() {
        afterNextRender(() => this.watchTrack());
    }

    /**
     * A swipe ends with the finger over a day, and that would otherwise read as a tap on it.
     * Any horizontal travel — or the browser taking the gesture over to pan the track, which
     * it signals by cancelling the pointer — disarms the click that follows.
     */
    protected onPressStart(event: PointerEvent): void {
        this.pressStartX = event.clientX;
        this.swiped = false;
    }

    protected onPressMove(event: PointerEvent): void {
        if (Math.abs(event.clientX - this.pressStartX) > SWIPE_SLOP_PX) {
            this.swiped = true;
        }
    }

    protected onPressCancel(): void {
        this.swiped = true;
    }

    protected selectDay(date: Date): void {
        if (this.swiped) {
            return;
        }

        this.day.set(date);
    }

    isSelectedDay(date: Date): boolean {
        return date.toDateString() === this.day().toDateString();
    }

    hasRecord(date: Date): boolean {
        return hasRecordUtil(date, this.taskList());
    }

    /** Where `scrollend` is unavailable, a quiet `scroll` stands in for it. */
    protected onScroll(): void {
        if ('onscrollend' in window) {
            return;
        }

        if (this.settleTimer) {
            clearTimeout(this.settleTimer);
        }

        this.settleTimer = setTimeout(() => this.settle(), SETTLE_DELAY_MS);
    }

    protected settle(): void {
        const track = this.track()?.nativeElement;

        if (!track || !track.clientWidth) {
            return;
        }

        const page = Math.round(track.scrollLeft / track.clientWidth);

        // Parking lands back on the centre page, where this is a no-op — no guard flag needed.
        if (page === CENTER_PAGE) {
            return;
        }

        this.anchor.set(
            addDays(this.anchor(), (page - CENTER_PAGE) * VISIBLE_DAYS)
        );
        this.park();
    }

    /**
     * The first render measures zero while the view is still coming in, so parking then
     * would leave the strip resting on the previous week. The observer fires once on
     * connect and again on any resize, which also re-centres it after a rotation.
     */
    private watchTrack(): void {
        const track = this.track()?.nativeElement;

        if (!track) {
            return;
        }

        const observer = new ResizeObserver(() => this.park());
        observer.observe(track);
        this.destroyRef.onDestroy(() => observer.disconnect());
    }

    /**
     * The three pages keep their geometry when the days behind them change, so the jump
     * back to the centre is purely a scroll offset. Snapping is off for the step because
     * it otherwise re-snaps and carries on scrolling.
     */
    private park(): void {
        const track = this.track()?.nativeElement;

        if (!track || !track.clientWidth || track.scrollLeft === track.clientWidth) {
            return;
        }

        track.style.scrollSnapType = 'none';
        track.style.scrollBehavior = 'auto';
        track.scrollLeft = track.clientWidth;

        // Two frames: iOS Safari paints the restored snapping before the offset lands.
        requestAnimationFrame(() =>
            requestAnimationFrame(() => {
                track.style.scrollSnapType = '';
                track.style.scrollBehavior = '';
            })
        );
    }
}
