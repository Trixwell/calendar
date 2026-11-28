import {
    AfterViewInit, ChangeDetectionStrategy, ChangeDetectorRef,
    Component, computed,
    ContentChild, effect,
    ElementRef, HostListener, inject, input, model, OnDestroy,
    OnInit,
    QueryList,
    signal,
    TemplateRef,
    ViewChild,
    ViewChildren
} from '@angular/core';
import {DatePipe, NgClass, NgTemplateOutlet} from "@angular/common";
import {CalendarEvent} from "../../../../contracts/calendar-event";
import {isTimeOffBlock} from "../../../../util/util";

/** Smallest footprint an event gets when packing lanes, so zero-length bookings still collide. */
const MIN_LAYOUT_MINUTES = 15;

export interface PositionedEvent {
    event: CalendarEvent;
    top: number;
    height: number;
    /** 0-based column within a cluster of overlapping bookings. */
    lane: number;
    /** How many columns that cluster needs. */
    lanes: number;
}
import {LoadIndicatorComponent} from "../load-indicator/load-indicator.component";
import {LoadPercentComponent} from "../calendar-day-slider/load-percent/load-percent.component";
import {CALENDAR_VIEWPORT} from "../../../../providers/calendar-viewport.provider";
import {interval, Subscription} from "rxjs";
import {CalendarView} from "../../entity";
import {CdkDrag, CdkDragEnd, CdkDragStart} from "@angular/cdk/drag-drop";
import {isSameDay} from "date-fns";
import {CalendarLocale} from "../../../../i18n/calendar-locale";
import {clampToRange, dateFromY, isFullDayOff, isPastDate, quantizeEndY, quantizeStartY} from "../../../../util/util";
import {MobileRangeSelectionComponent} from "./mobile-range-selection/mobile-range-selection.component";

@Component({
  selector: 'app-calendar-grid',
    imports: [
        DatePipe,
        LoadIndicatorComponent,
        LoadPercentComponent,
        MobileRangeSelectionComponent,
        NgClass,
        NgTemplateOutlet,
    ],
  templateUrl: './calendar-grid.component.html',
  styleUrl: './calendar-grid.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CalendarGridComponent implements OnInit, AfterViewInit, OnDestroy{
    mode = input<CalendarView>(CalendarView.DAY);
    dates = input<Date[]>([]);
    events = input<CalendarEvent[]>([]);
    startHour = input(0);
    endHour = input(24);

    workStartMinute = input<number | null>(null);
    workEndMinute = input<number | null>(null);
    selectableStartHour = computed(() => (this.workStartMinute() ?? this.startHour() * 60) / 60);
    selectableEndHour = computed(() => (this.workEndMinute() ?? this.endHour() * 60) / 60);
    hourHeight = input(60);

    onSlotClick = input<(date: Date) => void>(() => {});
    onHeaderClick = input<(day: Date) => void>(() => {});
    onRangeSelect = input<(start: Date, end: Date) => void>(() => {});
    onEventDrop = input<
        (event: CalendarEvent, oldStart: Date, newStart: Date) => void
    >(() => {});

    selectedDates = model<Date[]>([]);

    @ContentChild('dayCol', { static: false }) dayColTemplate!: TemplateRef<any>;
    @ViewChild('container', { static: true }) containerRef!: ElementRef<HTMLElement>;
    @ViewChild('dayHeaderContainer', { read: ElementRef, static: true })
    dayContainerRef!: ElementRef<HTMLElement>;
    @ViewChildren(MobileRangeSelectionComponent)
    mobileRangeComponents!: QueryList<MobileRangeSelectionComponent>;

    timerLine!: Subscription;
    nowLineTop = 0;
    currentTimeLine = new Date();

    moved = false;
    isDragging = false;
    isSelecting = false;

    selectingDay: Date | null = null;
    activeMobileSelectionDay = signal<Date | null>(null);
    startY = 0;
    containerRect!: DOMRect;
    selectionTop = 0;
    selectionHeight = 0;
    selectionStart!: Date;
    selectionEnd!: Date;

    private gridBodyRect!: DOMRect;
    private dragPrevStart!: Date;
    private pendingDrag?: CdkDrag;

    private boundMove = this.onDocumentMove.bind(this);
    private boundUp = this.onDocumentUp.bind(this);

    @ViewChild('headerCell', { static: true }) headerCell!: ElementRef<HTMLElement>;
    headerOffset = 0;

    isMobile;

    private datesRangeKey = computed(() => this.dates().map(d => d.getTime()).join(','));

    private readonly viewport = inject(CALENDAR_VIEWPORT);
    protected readonly locale = inject(CalendarLocale);
    protected readonly labels = this.locale.labels;

    constructor(protected cdr: ChangeDetectorRef) {
        this.isMobile = this.viewport.isMobile;

        effect(() => {
            this.datesRangeKey();
            this.resetSelectionState();
            this.selectedDates.set([]);
        });
    }

    /** Equal one-hour rows anchored at the grid start (so a 11:25 start gives 11:25, 12:25, ...). */
    hours = computed(() => {
        const startMinute = Math.round(this.startHour() * 60);
        const count = Math.ceil((Math.round(this.endHour() * 60) - startMinute) / 60);

        return Array.from({length: Math.max(0, count)}, (_, i) => {
            const minute = startMinute + i * 60;

            return {
                hour: Math.floor(minute / 60),
                label: `${Math.floor(minute / 60)}:${String(minute % 60).padStart(2, '0')}`,
                height: this.hourHeight(),
            };
        });
    });

    private resetSelectionState(): void {
        this.isSelecting = false;
        this.selectingDay = null;
        this.moved = false;
        this.cancelMobileSelections();
        this.activeMobileSelectionDay.set(null);
        this.cdr.markForCheck();
    }

    @HostListener('document:click', ['$event'])
    onDocumentInteraction(event: MouseEvent): void {
        const target = event.target;
        if (target instanceof Element && target.closest('.mobile-selection-bar, .mobile-selection')) return;

        this.cancelMobileSelections();
    }

    onMobileSelectionClosed(day: Date): void {
        if (this.activeMobileSelectionDay()?.getTime() === day.getTime()) {
            this.activeMobileSelectionDay.set(null);
        }
    }

    private cancelMobileSelections(): void {
        this.mobileRangeComponents?.forEach(c => {
            if (c.mobileSelectionActive) c.cancelMobileSelection();
        });
    }

    ngOnInit(): void {
        this.timerLine = interval(60_000).subscribe(() => {
            this.currentTimeLine = new Date();
            this.updateNowLine();
            this.cdr.markForCheck();
        });
    }

    private getCellWidth(): number {
        const lbl = this.dayContainerRef.nativeElement.querySelector('.day-label') as HTMLElement;
        return lbl.getBoundingClientRect().width;
    }

    onEventDragStarted(ev: CdkDragStart) {
        this.isDragging = true;
        this.isSelecting = false;
        this.pendingDrag = ev.source;

        this.dragPrevStart = (ev.source.data.event as CalendarEvent).getStart();
        this.gridBodyRect = this.containerRef.nativeElement.getBoundingClientRect();
    }

    onEventDragEnded(ev: CdkDragEnd) {
        const elRect = ev.source.element.nativeElement.getBoundingClientRect();
        const relY = elRect.top  - this.gridBodyRect.top  - this.headerOffset;
        const relX = elRect.left - this.gridBodyRect.left;

        const maxY = (this.endHour() - this.startHour()) * this.hourHeight();
        const steppedTop = quantizeStartY(
            Math.max(0, Math.min(maxY, relY)), this.hourHeight()
        );

        const idx = Math.min(Math.max(
            Math.floor(relX / this.getCellWidth()
            ), 0), this.dates().length - 1);
        const day = this.dates()[idx];

        const newDate = dateFromY(day, steppedTop, this.startHour(), this.endHour(), this.hourHeight());
        newDate.setHours(newDate.getHours() - 1)

        this.onEventDrop()(ev.source.data.event, this.dragPrevStart, newDate);

        const kill = (e: MouseEvent) => { e.preventDefault(); e.stopPropagation(); };
        document.addEventListener('click', kill, { capture: true, once: true });

        this.isDragging = false;
        this.cdr.markForCheck();
    }

    private positionedEventsByDay = computed(() => {
        const map = new Map<string, PositionedEvent[]>();
        for (const e of this.events()) {
            const s = e.getStart();
            const key = s.toDateString();
            const eDate = e.getEnd();
            const top = ((s.getHours() * 60 + s.getMinutes()) / 60 - this.startHour()) * this.hourHeight();
            const height = ((eDate.getTime() - s.getTime()) / (1000 * 60 * 60)) * this.hourHeight();
            if (!map.has(key)) map.set(key, []);
            map.get(key)!.push({ event: e, top, height, lane: 0, lanes: 1 });
        }
        for (const items of map.values()) {
            this.assignLanes(items);
        }
        return map;
    });

    /**
     * Packs simultaneous bookings into side-by-side lanes. Without this they share one `top` at
     * full width and the later one is drawn straight over the earlier, so a double booking looks
     * like a single appointment. Time-off blocks stay full width and take no lane.
     */
    private assignLanes(items: PositionedEvent[]): void {
        const bookings = items.filter(i => !isTimeOffBlock(i.event));
        // A zero-length booking (end === start) would never "overlap" anything, so give every
        // event a minimum footprint for layout purposes only.
        const span = (i: PositionedEvent): [number, number] => {
            const start = i.event.getStart().getTime();
            const end = Math.max(i.event.getEnd().getTime(), start + MIN_LAYOUT_MINUTES * 60_000);
            return [start, end];
        };

        bookings.sort((a, b) => span(a)[0] - span(b)[0] || span(a)[1] - span(b)[1]);

        let cluster: PositionedEvent[] = [];
        let laneEnds: number[] = [];
        const closeCluster = () => {
            const lanes = laneEnds.length || 1;
            for (const item of cluster) {
                item.lanes = lanes;
            }
            cluster = [];
            laneEnds = [];
        };

        for (const item of bookings) {
            const [start, end] = span(item);
            if (laneEnds.length > 0 && laneEnds.every(laneEnd => laneEnd <= start)) {
                closeCluster();
            }

            let lane = laneEnds.findIndex(laneEnd => laneEnd <= start);
            if (lane === -1) {
                lane = laneEnds.length;
                laneEnds.push(end);
            } else {
                laneEnds[lane] = end;
            }

            item.lane = lane;
            cluster.push(item);
        }

        closeCluster();
    }

    generatePositionEvents(day: Date) {
        return this.positionedEventsByDay().get(day.toDateString()) ?? [];
    }

    isToday(d: Date): boolean {
        return new Date().toDateString() === d.toDateString();
    }

    isWeekend(d: Date): boolean {
        return d.getDay() === 0 || d.getDay() === 6;
    }

    private updateNowLine() {
        const now = new Date();
        const minutesSinceStart =
            now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60 - this.startHour() * 60;

        this.nowLineTop = (minutesSinceStart / 60) * this.hourHeight() + 20;
    }

    onSelectionStart(e: MouseEvent, day: Date) {
        if(this.isDragging){
            return;
        }

        e.preventDefault();
        const el = e.currentTarget as HTMLElement;
        this.containerRect = el.getBoundingClientRect();

        const maxY = this.containerRect.height - this.headerOffset;
        const rawY = Math.max(0, Math.min(maxY, e.clientY - this.containerRect.top - this.headerOffset));

        this.startY = quantizeStartY(rawY, this.hourHeight());

        this.selectionTop = this.startY;
        this.selectionHeight = 0;
        this.selectionStart = dateFromY(day, this.startY, this.startHour(), this.endHour(), this.hourHeight());

        this.moved = false;
        this.isSelecting = true;
        this.selectingDay = day;

        document.addEventListener('mousemove', this.boundMove);
        document.addEventListener('mouseup', this.boundUp);
    }

    private onDocumentUp(e: MouseEvent) {
        if (this.isSelecting && this.selectingDay) {
            if (this.moved) {
                const [start, end] = clampToRange(
                    this.selectingDay, this.selectionStart, this.selectionEnd, this.selectableStartHour(), this.selectableEndHour()
                );
                this.onRangeSelect()(start, end);
            } else if(!this.isDragging) {
                this.gridClick(e, this.selectingDay);
            }
        }

        this.isSelecting = false;
        this.selectingDay = null;
        this.cdr.markForCheck();

        document.removeEventListener('mousemove', this.boundMove);
        document.removeEventListener('mouseup', this.boundUp);
    }

    gridClick(e: MouseEvent, day: Date) {
        const y = e.clientY - this.containerRect.top - this.headerOffset;
        const hoursFrac = this.startHour() + y / this.hourHeight();
        if (hoursFrac < this.selectableStartHour() || hoursFrac > this.selectableEndHour()) return;

        const date = new Date(day);
        date.setHours(
            Math.floor(hoursFrac),
            Math.round((hoursFrac % 1) * 60)
        );
        this.onSlotClick()(date);
    }

    private onDocumentMove(e: MouseEvent) {
        if (!this.isSelecting || !this.selectingDay) return;
        this.moved = true;

        const maxY = this.containerRect.height - this.headerOffset;
        const rawY = Math.max(0, Math.min(maxY, e.clientY - this.containerRect.top - this.headerOffset));
        const endY = quantizeEndY(rawY, this.hourHeight());

        let topY = this.startY;
        let height = endY - this.startY;
        if (height < 0) {
            topY = endY;
            height = -height;
        }

        this.selectionTop = topY;
        this.selectionHeight = height;

        this.selectionStart = dateFromY(this.selectingDay!, topY, this.startHour(), this.endHour(), this.hourHeight());
        this.selectionEnd = dateFromY(this.selectingDay!, topY + height, this.startHour(), this.endHour(), this.hourHeight());
        this.cdr.markForCheck();
    }

    dayHeaderClick(date: Date){
        if (isPastDate(date)) return this;

        this.toggleSelectedDate(date);
        this.onHeaderClick()(date);

        return this;
    }

    private hasDate(list: Date[], d: Date): boolean {
        return list.some(x => isSameDay(x, d));
    }

    private toggleSelectedDate(date: Date): void {
        const list = this.selectedDates();
        if (this.hasDate(list, date)) {
            this.selectedDates.set(list.filter(d => !isSameDay(d, date)));
        } else {
            this.selectedDates.set([...list, new Date(date)]);
        }
    }

    isSelected(date: Date): boolean {
        return this.hasDate(this.selectedDates(), date);
    }

    showNowLine(): boolean {
        const now = new Date();
        const start = this.startHour();
        const end   = this.endHour();

        const nowH = now.getHours() + now.getMinutes() / 60 + now.getSeconds() / 3600;

        const dates = this.dates?.() ?? [];
        const todayVisible = !dates.length || dates.some(d => d.toDateString() === now.toDateString());

        return todayVisible && nowH >= start && nowH <= end;
    }

    ngAfterViewInit() {
        setTimeout(() => {
            this.updateNowLine();
            this.cdr.detectChanges();
        }, 0);

        this.headerOffset = 0;
    }

    ngOnDestroy() {
        this.timerLine?.unsubscribe();
        document.removeEventListener('mousemove', this.boundMove);
        document.removeEventListener('mouseup', this.boundUp);
    }

    protected Date = Date;
    protected readonly CalendarView = CalendarView;
    protected readonly isFullDayOff = isFullDayOff;
    protected readonly isPastDate = isPastDate;
}
