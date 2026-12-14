import {ChangeDetectionStrategy, Component, computed, ContentChild, HostListener, inject, input, model, output, signal, TemplateRef} from '@angular/core';
import {
    addDays,
    eachDayOfInterval,
    endOfMonth,
    endOfWeek,
    format, isSameDay,
    isSameMonth,
    isToday,
    startOfMonth,
    startOfWeek
} from "date-fns";
import {DatePipe, NgTemplateOutlet} from "@angular/common";
import {isPastDate} from "../../../../../util/util";
import {CalendarEvent} from "../../../../../contracts/calendar-event";
import {CalendarUserContext} from "../../../../../contracts/calendar-user-context";
import {CALENDAR_VIEWPORT} from "../../../../../providers/calendar-viewport.provider";
import {CalendarLocale} from "../../../../../i18n/calendar-locale";

@Component({
    selector: 'app-calendar-grid-month',
    imports: [
        NgTemplateOutlet,
        DatePipe,
    ],
    templateUrl: './calendar-grid-month.component.html',
    styleUrl: './calendar-grid-month.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CalendarGridMonthComponent {
    startDate = input.required<Date>();
    taskList = input<CalendarEvent[]>([]);
    maxVisiblePerDay = input<number>(3);
    loadMap = input<Record<string, number>>({});
    user = input<CalendarUserContext | null>(null);
    selectionMode = input<boolean>(false);

    selectedKeys = model<Date[]>([]);

    onDayClick = input<(date: Date) => void>(() => {});
    onDayDblClick = input<(date: Date) => void>(() => {});
    onWeekdayHeaderClick = input<(weekday: number) => void>(() => {});
    onEventClick = input<(event: CalendarEvent, date: Date) => void>(() => {});
    onMoreClick = input<(date: Date) => void>(() => {});
    onEventDrop = input<(p: { event: CalendarEvent; from: Date; to: Date }) => void>(() => {});

    daySelectionRequested = output<Date>();

    /**
     * A day was tapped, with the cell to anchor against.
     *
     * Emitted before the guards below, so the list opens for a past day and on a phone
     * too: looking at what a day holds is not the same as editing it, and those guards
     * exist to protect selection, not reading.
     */
    dayOpen = output<{ date: Date; anchor: HTMLElement }>();

    /**
     * Month is the bottom of the zoom ladder: there is no coarser view to fall to, so
     * this only ever steps back in, to the week. The day/week grid owns the other rungs.
     */
    readonly viewZoom = output<'in'>();
    private static readonly LADDER_IN = 1.25;
    private pinchStartSpread = 0;

    @HostListener('touchstart', ['$event'])
    protected onPinchStart(event: TouchEvent): void {
        this.pinchStartSpread = event.touches.length === 2 ? this.pinchSpread(event.touches) : 0;
    }

    @HostListener('touchmove', ['$event'])
    protected onPinchMove(event: TouchEvent): void {
        if (this.pinchStartSpread <= 0 || event.touches.length < 2) {
            return;
        }

        if (this.pinchSpread(event.touches) / this.pinchStartSpread <= CalendarGridMonthComponent.LADDER_IN) {
            return;
        }

        // Cleared first: the week is about to mount, and a second step would skip it.
        this.pinchStartSpread = 0;
        this.viewZoom.emit('in');
    }

    @HostListener('touchend')
    @HostListener('touchcancel')
    protected onPinchEnd(): void {
        this.pinchStartSpread = 0;
    }

    /** iOS WKWebView ignores user-scalable=no; without this the page zooms instead. */
    @HostListener('gesturestart', ['$event'])
    protected onGesture(event: Event): void {
        if (this.pinchStartSpread > 0) {
            event.preventDefault();
        }
    }

    private pinchSpread(touches: TouchList): number {
        return Math.hypot(
            touches[0].clientX - touches[1].clientX,
            touches[0].clientY - touches[1].clientY,
        );
    }

    @ContentChild('monthCell', {read: TemplateRef}) monthCellTpl?: TemplateRef<any>;
    @ContentChild('monthEvent', {read: TemplateRef}) monthEventTpl?: TemplateRef<any>;

    isMobile;

    private touchStartX = 0;
    private touchStartY = 0;
    private touchMoved = false;
    private touchIgnoreCell = false;
    private lastTapKey: string | null = null;
    private lastTapTime = 0;
    private lastDoubleTapAt = 0;

    private readonly TAP_MOVE_THRESHOLD = 6;
    private readonly DOUBLE_TAP_MS = 300;
    private readonly LONG_PRESS_MS = 450;
    private readonly LONG_PRESS_CLICK_GUARD_MS = 500;

    private longPressTimer: ReturnType<typeof setTimeout> | null = null;
    private longPressFired = false;
    private lastLongPressAt = 0;
    protected readonly pressingDay = signal<Date | null>(null);

    private readonly viewport = inject(CALENDAR_VIEWPORT);
    protected readonly locale = inject(CalendarLocale);

    constructor() {
        this.isMobile = this.viewport.isMobile;
    }

    weekdayNames = computed(() => {
        const start = startOfWeek(new Date(), { weekStartsOn: this.locale.weekStartsOn, locale: this.locale.dateFnsLocale });
        const fmt = this.isMobile() ? 'EEEEEE' : 'EEEE';
        return eachDayOfInterval({ start, end: addDays(start, 6) })
            .map(d => {
                const s = format(d, fmt, { locale: this.locale.dateFnsLocale });
                return s.charAt(0).toLocaleUpperCase(this.locale.intlTag) + s.slice(1);
            });
    });

    eventsByDay = computed(() => {
        const map = new Map<string, CalendarEvent[]>();
        for (const t of this.taskList()) {
            const k = format(t.getStart(), 'yyyy-MM-dd');
            if (!map.has(k)) map.set(k, []);
            map.get(k)!.push(t);
        }
        return map;
    });

    gridWeeks = computed(() => {
        const mStart = startOfMonth(this.startDate());
        const mEnd = endOfMonth(this.startDate());
        const gStart = startOfWeek(mStart, {weekStartsOn: this.locale.weekStartsOn});
        const gEnd = endOfWeek(mEnd, {weekStartsOn: this.locale.weekStartsOn});

        const days: Date[] = [];
        for (let d = gStart; d <= gEnd; d = addDays(d, 1)) days.push(d);

        const weeks: Date[][] = [];
        for (let i = 0; i < days.length; i += 7) weeks.push(days.slice(i, i + 7));
        return weeks;
    });

    inMonth(d: Date) {
        return isSameMonth(d, this.startDate());
    }

    today(d: Date) {
        return isToday(d);
    }

    isWorkingDay(d: Date): boolean {
        const hours = this.user()?.getDayHours(d);
        return !!hours?.isWorkingDay;
    }

    isTimeOff(d: Date) {
        const list = this.taskList() ?? [];
        return list.some((item: CalendarEvent) => {
            const sameDay = isSameDay(item.getStart(), d);
            if (!sameDay) return false;

            return item.isBlocking();
        });
    }

    weekday(d: Date) {
        return ((d.getDay() - this.locale.weekStartsOn + 7) % 7) + 1;
    }

    private hasDate(list: Date[], d: Date): boolean {
        return list.some(x => isSameDay(x, d));
    }

    private removeDates(list: Date[], toRemove: Date[]): Date[] {
        return list.filter(x => !toRemove.some(y => isSameDay(x, y)));
    }

    private weekdayDates(idx: number): Date[] {
        const res: Date[] = [];
        for (const week of this.gridWeeks()) {
            for (const d of week) if (this.weekday(d) === idx && this.inMonth(d)) res.push(d);
        }
        return res;
    }

    isSelected(d: Date) {
        return this.hasDate(this.selectedKeys(), d);
    }

    isPressing(d: Date) {
        const pressing = this.pressingDay();
        return !!pressing && isSameDay(pressing, d);
    }

    toggleSelect(d: Date, event?: MouseEvent) {
        // a long-press that just entered selection mode is followed by the browser's synthetic
        // click on touch release — ignore it so it doesn't immediately undo the seeded selection
        if (performance.now() - this.lastLongPressAt < this.LONG_PRESS_CLICK_GUARD_MS) return this;

        if (!this.selectionMode() && event?.currentTarget instanceof HTMLElement) {
            this.dayOpen.emit({ date: d, anchor: event.currentTarget });
        }

        if (isPastDate(d)) return this;
        if (this.isMobile() && !this.selectionMode()) return this;

        const list = [...this.selectedKeys()];
        const hasShift = event?.shiftKey ?? false;
        const mobile = this.isMobile() || window.matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0;

        if (hasShift || mobile) {
            if (this.hasDate(list, d)) {
                this.selectedKeys.set(list.filter(x => !isSameDay(x, d)));
            } else {
                this.selectedKeys.set([...list, new Date(d)]);
            }
        } else {
            this.selectedKeys.set([new Date(d)]);
        }

        this.onDayClick()(d);

        return this;
    }

    onCellTouchStart(date: Date, e: TouchEvent): void {
        const target = e.target as HTMLElement;
        this.touchIgnoreCell = this.isMobile()
            ? !!target.closest('a, button')
            : !!target.closest('app-calendar-event, a, button');

        const touch = e.touches[0];
        this.touchStartX = touch.clientX;
        this.touchStartY = touch.clientY;
        this.touchMoved = false;
        this.longPressFired = false;

        if (this.selectionMode() || this.touchIgnoreCell) return;

        if (!isPastDate(date)) {
            this.pressingDay.set(date);
            this.longPressTimer = setTimeout(() => {
                this.longPressFired = true;
                this.lastLongPressAt = performance.now();
                this.pressingDay.set(null);
                this.daySelectionRequested.emit(date);
            }, this.LONG_PRESS_MS);
        }
    }

    onCellTouchMove(e: TouchEvent): void {
        if (this.selectionMode() || this.touchIgnoreCell) return;

        const touch = e.touches[0];
        const dx = Math.abs(touch.clientX - this.touchStartX);
        const dy = Math.abs(touch.clientY - this.touchStartY);

        if (dx > this.TAP_MOVE_THRESHOLD || dy > this.TAP_MOVE_THRESHOLD) {
            this.touchMoved = true;
            this.cancelLongPress();
        }
    }

    onCellTouchEnd(date: Date, e: TouchEvent): void {
        this.cancelLongPress();

        if (this.longPressFired) {
            this.longPressFired = false;
            this.lastTapKey = null;
            return;
        }

        if (this.selectionMode() || this.touchIgnoreCell) {
            this.lastTapKey = null;
            this.lastTapTime = 0;
            return;
        }

        if (this.touchMoved) {
            this.touchMoved = false;
            this.lastTapKey = null;
            return;
        }

        const key = format(date, 'yyyy-MM-dd');
        const now = Date.now();

        if (this.lastTapKey === key && (now - this.lastTapTime) <= this.DOUBLE_TAP_MS) {
            this.lastTapKey = null;
            this.lastDoubleTapAt = performance.now();
            this.onDayDblClick()(date);
            return;
        }

        this.lastTapKey = key;
        this.lastTapTime = now;
    }

    private cancelLongPress(): void {
        if (this.longPressTimer !== null) {
            clearTimeout(this.longPressTimer);
            this.longPressTimer = null;
        }
        this.pressingDay.set(null);
    }

    onDayDoubleClick(d: Date): void {
        // Safari (and sometimes Chrome Android) synthesizes a native dblclick from a double-tap;
        // if the touch handlers already handled this double-tap, ignore the synthesized one.
        if (performance.now() - this.lastDoubleTapAt < 700) return;
        this.onDayDblClick()(d);
    }

    selectWeekday(idx: number) {
        if (this.isMobile() && !this.selectionMode()) return;

        const current = [...this.selectedKeys()];
        const targets = this.weekdayDates(idx);

        if (targets.length === 0) {
            this.onWeekdayHeaderClick()(idx);
            return;
        }

        const allSelected = targets.every(t => this.hasDate(current, t));
        if (allSelected) {
            this.selectedKeys.set(this.removeDates(current, targets));
        } else {
            const merged = [...current];
            for (const t of targets) {
                if (!this.hasDate(merged, t)) merged.push(new Date(t));
            }
            this.selectedKeys.set(merged);
        }

        this.onWeekdayHeaderClick()(idx);
    }


    eventsFor(d: Date) {
        return this.eventsByDay().get(format(d, 'yyyy-MM-dd')) ?? [];
    }

    visibleEvents(d: Date) {
        return this.eventsFor(d).slice(0, this.maxVisiblePerDay());
    }

    moreCount(d: Date) {
        const total = this.eventsFor(d).length;
        return Math.max(0, total - this.maxVisiblePerDay());
    }
}
