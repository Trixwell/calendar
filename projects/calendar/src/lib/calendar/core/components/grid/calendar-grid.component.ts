import {
    AfterViewInit, ChangeDetectionStrategy, ChangeDetectorRef,
    Component, computed,
    ContentChild, effect,
    ElementRef, HostListener, inject, input, model, OnDestroy,
    OnInit,
    output,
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
import {CdkDrag, CdkDragEnd, CdkDragMove, CdkDragStart} from "@angular/cdk/drag-drop";
import {isSameDay} from "date-fns";
import {CalendarLocale} from "../../../../i18n/calendar-locale";
import {clampToRange, dateFromY, isFullDayOff, isPastDate, quantizeNearestY, quantizeStartY, quantizeTapY} from "../../../../util/util";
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
  host: {
      '[style.--day-col]': 'dayColCss()',
  },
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
    /** Hour the grid should be scrolled to on load; null leaves it at the top. */
    focusHour = input<number | null>(null);
    /** Slot to keep marked while something acts on it, e.g. an open action popover. */
    highlightRange = input<{ start: Date; end: Date } | null>(null);

    /** Position of `highlightRange` within its day column. */
    readonly highlight = computed(() => {
        const range = this.highlightRange();

        if (!range) {
            return null;
        }

        const minutes = (date: Date) => date.getHours() * 60 + date.getMinutes();
        const top = (minutes(range.start) / 60 - this.startHour()) * this.hourPx();
        const height = Math.max(
            (minutes(range.end) - minutes(range.start)) / 60 * this.hourPx(),
            this.hourPx() / 4,
        );

        return { day: range.start, top, height };
    });

    onSlotClick = input<(date: Date) => void>(() => {});
    /**
     * Whether dragging empty time creates a range.
     *
     * Off for a viewer who cannot create anything -- a client looking at their own
     * bookings was still being offered "Drag to select a time range".
     */
    allowRangeSelect = input(true);
    onHeaderClick = input<(day: Date) => void>(() => {});
    onRangeSelect = input<(start: Date, end: Date) => void>(() => {});
    onEventDrop = input<
        (event: CalendarEvent, oldStart: Date, newStart: Date) => void
    >(() => {});
    /** The press has become a drag. The host can confirm it — a haptic tick, say. */
    onEventDragStart = input<(event: CalendarEvent) => void>(() => {});

    /** Pinch zoom on the time axis. 1 is the layout's own hour height. */
    readonly zoomScale = signal(1);
    /** True while two fingers are down, so every other gesture stands aside. */
    readonly pinching = signal(false);
    /**
     * Pinching past the end of a view's own range steps to the next one: day is the
     * top of the ladder, month the bottom, and the week in between is the only view
     * with room to scale inside itself.
     *
     * Emitted rather than acted on, because the grid does not own the view -- the
     * calendar does, and it has to go through setView() so the stored preference and
     * the view dropdown stay in step with the gesture.
     */
    readonly viewZoom = output<'in' | 'out'>();
    /** How far past a bound the pinch must go to step. Deliberate, not a twitch. */
    private static readonly LADDER_IN = 1.25;
    private static readonly LADDER_OUT = 0.8;
    /** A floor low enough to be unreachable in practice; the fitted week is the real one. */
    private static readonly ZOOM_FLOOR = 0.1;
    /**
     * The hour height everything is measured against.
     *
     * Zoom lives in week view alone. Day is where an hour is already as tall as the
     * layout makes it, so there is nothing above it to scale into; month has no hours
     * at all. Scaling the week down stops where the whole day fits the scrollport --
     * past that there is nothing left to reveal, which is exactly where month begins.
     */
    readonly hourPx = computed(() => Math.round(this.hourHeight() * this.zoomScale()));

    /** The phone week layout's own column width, which the zoom scales from. */
    private static readonly DAY_COL_BASE = 120;
    /**
     * A backstop, not the working floor -- the zoom range is derived from the
     * scrollport, so the column lands on whatever fits. 38px is the narrowest that
     * still clears seven columns on a 320px screen, the smallest this app runs on,
     * and a weekday and date still read at it.
     */
    private static readonly DAY_COL_MIN = 38;
    private static readonly DAY_COL_MAX = 240;

    /** Column width for the week, in px. Day view has one column and does not scale. */
    readonly dayPx = computed(() => {
        if (this.mode() !== CalendarView.WEEK) {
            return CalendarGridComponent.DAY_COL_BASE;
        }

        // Floored, not rounded: at the bottom of the range the seven columns have to
        // fit the scrollport, and rounding up puts them a pixel or three over it --
        // which is a scrollbar and a sliver of Sunday just off the edge.
        return Math.floor(
            Math.min(
                CalendarGridComponent.DAY_COL_MAX,
                Math.max(
                    CalendarGridComponent.DAY_COL_MIN,
                    CalendarGridComponent.DAY_COL_BASE * this.zoomScale(),
                ),
            ),
        );
    });
    protected readonly dayColCss = computed(() => `${this.dayPx()}px`);
    /** Dragging a block's bottom edge: same start, a length the master chose. */
    onEventResize = input<
        (event: CalendarEvent, oldEnd: Date, newEnd: Date) => void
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
    /** Day columns give the horizontal origin and pitch for snapping. */
    private dragColumnRect: DOMRect | null = null;
    /** Page y that `top: 0` renders at, calibrated from the dragged block itself. */
    private dragOriginTop = 0;
    /** Height of the block being dragged, so it cannot be snapped past the last hour. */
    private dragHeight = 0;
    private settleTimer = 0;
    /** Scroll containers the grid sits in, so a drag can reach hours and days off-screen. */
    private dragScroller: HTMLElement | null = null;
    private dragScrollerX: HTMLElement | null = null;
    private dragScrollStart = { top: 0, left: 0 };
    /**
     * Sideways scroll ceiling, measured before the drag. The dragged block is transformed
     * out of its column, which inflates the scroller's own scrollWidth as it travels, so
     * reading the limit live lets auto-scroll run off the end of the week and snap back.
     */
    private dragScrollMaxLeft = 0;
    private autoScrollFrame = 0;
    private autoScrollStep = { x: 0, y: 0 };
    /** Pointer travel CDK has applied, and the extra offset auto-scrolling owes the block. */
    private dragDistance = { x: 0, y: 0 };
    private scrollCompensation = { x: 0, y: 0 };

    /** Distance from a scrollport edge that starts auto-scrolling, and its top speed. */
    private static readonly EDGE_ZONE_PX = 64;
    private static readonly EDGE_SPEED_PX = 18;
    /** Sideways travel is shorter than a day's worth of hours, but not by enough to crawl. */
    private static readonly EDGE_SPEED_X_PX = 14;
    private focusedRangeKey: string | null = null;
    private focusedHour: number | null = null;
    private todayScrolledKey: string | null = null;
    /** Block held at its dropped position until the saved data comes back. */
    private pendingCommit: { el: HTMLElement; drag: CdkDrag } | null = null;

    private static readonly SETTLING_CLASS = 'event-wrapper--settling';
    /** Backstop: if no new data ever arrives, put the block back where the data says. */
    private static readonly SETTLE_TIMEOUT_MS = 8000;

    /** Snapped start/end of the event under the cursor, so the block shows the time it would land on. */
    readonly dragPreview = signal<{ eventId: unknown; start: Date; end: Date } | null>(null);
    /** Snapped slot outline drawn under the dragged block. */
    readonly dropTarget = signal<{ day: Date; top: number; height: number } | null>(null);

    /** Shortest a booking may be dragged down to, so it cannot be resized out of existence. */
    private static readonly MIN_DURATION_MINUTES = 15;
    /** Travel a grab has to cover before it counts as a resize rather than a tap. */
    private static readonly RESIZE_THRESHOLD_PX = 4;
    private resize: {
        event: CalendarEvent;
        el: HTMLElement;
        day: Date;
        /** Where the block's top and bottom edges sit in the column's own coordinates. */
        topY: number;
        bottomY: number;
        startClientY: number;
        moved: boolean;
        oldEnd: Date;
        newEnd: Date;
    } | null = null;
    /** Block held at the length it was resized to until that length comes back in the data. */
    private pendingResize: {
        el: HTMLElement;
        event: CalendarEvent;
        expectedEnd: number;
    } | null = null;
    private resizeTimer = 0;
    private boundResizeMove = this.onResizeMove.bind(this);
    private boundResizeUp = this.onResizeUp.bind(this);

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

        // New data means the move has been saved (or rejected and reloaded); either way
        // the template now lays the block out correctly, so release the held transform.
        effect(() => {
            const events = this.events();
            this.releaseSettled();

            // Only the refresh that actually carries the new length may release the block.
            // A reload emits at least once before the saved data arrives, and releasing on
            // that emission drops the block to its minimum height until the data lands.
            const pending = this.pendingResize;

            if (!pending) {
                return;
            }

            const saved = events.find(
                (event) => event.getId() === pending.event.getId()
            );

            if (saved && saved.getEnd().getTime() === pending.expectedEnd) {
                this.releaseResized();
            }
        });

        // A full-day grid opens at 00:00, which is never where the work is. Bring the
        // working hours into view once per range rather than on every data refresh.
        effect(() => {
            const key = this.datesRangeKey();
            const hour = this.focusHour();

            if (hour == null) {
                return;
            }

            // Bookings usually arrive after the first render, so the focus hour can move
            // earlier once they do. Only an earlier hour re-scrolls; anything later would
            // yank the view out from under someone already reading it.
            const sameRange = key === this.focusedRangeKey;
            if (sameRange && this.focusedHour !== null && hour >= this.focusedHour) {
                return;
            }

            this.focusedRangeKey = key;
            this.focusedHour = hour;
            window.setTimeout(() => this.scrollToHour(hour));
        });

        // A week wider than the screen opens on Monday, which hides today for most of the
        // week. Bring it into view once per range, not on every data refresh.
        effect(() => {
            const key = this.datesRangeKey();

            if (key === this.todayScrolledKey) {
                return;
            }

            this.todayScrolledKey = key;
            window.setTimeout(() => this.scrollToToday());
        });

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
                // Zero-padded: the gutter is a column of times read vertically, and
                // 9:00 against 10:00 made the hours jog a character left and right.
                label: `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`,
                height: this.hourPx(),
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
        if (this.pinching()) {
            ev.source.reset();
            return;
        }

        this.onEventDragStart()(ev.source.data.event as CalendarEvent);
        this.isDragging = true;
        this.isSelecting = false;
        this.pendingDrag = ev.source;

        // A second finger already waiting: it was held off while CDK's press delay ran,
        // so adopt it now rather than making the user lift and put it back down.
        if (this.touchPoints.size > 1) {
            const spare = [...this.touchPoints.entries()][this.touchPoints.size - 1];
            this.dragPanTouchId = spare[0];
            this.dragPanLastX = spare[1].x;
            this.dragPanLastY = spare[1].y;
        }

        this.dragPrevStart = (ev.source.data.event as CalendarEvent).getStart();
        this.gridBodyRect = this.containerRef.nativeElement.getBoundingClientRect();
        // Measured once: reading it per pointer move would thrash layout. The column
        // box is the origin events are positioned from, so it already accounts for the
        // grid header and the column's own top margin.
        const column = this.containerRef.nativeElement.querySelector('.day-col');
        this.dragColumnRect = column ? column.getBoundingClientRect() : null;

        // Derive the vertical origin from the block being dragged rather than from the
        // column box: the block is laid out at `top: item.top` in the same coordinate
        // space the drop outline uses, so this stays correct whatever the column's own
        // margins and header happen to be.
        const item = ev.source.data as { top?: number } | undefined;
        const blockRect = ev.source.element.nativeElement.getBoundingClientRect();
        this.dragOriginTop = blockRect.top - (item?.top ?? 0);
        this.dragHeight = blockRect.height;

        this.dragScroller = this.findScrollParent(this.containerRef.nativeElement, 'y');
        this.dragScrollerX = this.findScrollParent(this.containerRef.nativeElement, 'x');
        this.dragScrollStart = {
            top: this.dragScroller?.scrollTop ?? 0,
            left: this.dragScrollerX?.scrollLeft ?? 0,
        };
        this.dragScrollMaxLeft = this.dragScrollerX
            ? Math.max(0, this.dragScrollerX.scrollWidth - this.dragScrollerX.clientWidth)
            : 0;
        this.dragDistance = { x: 0, y: 0 };
        this.scrollCompensation = { x: 0, y: 0 };
    }

    /**
     * Nearest scrollable ancestor in the *flattened* tree: the grid is usually slotted
     * into a host whose scroller lives in its shadow root, which a plain parentNode walk
     * never reaches.
     */
    private findScrollParent(el: HTMLElement, axis: 'x' | 'y'): HTMLElement | null {
        // Start at the element itself: on phones the grid is its own scroll container,
        // so skipping straight to the parent finds nothing and edge-scroll never runs.
        let node: Node | null = el;

        while (node) {
            if (node instanceof ShadowRoot) {
                node = node.host;
                continue;
            }

            if (node instanceof HTMLElement) {
                const style = getComputedStyle(node);
                const overflow = axis === 'y' ? style.overflowY : style.overflowX;
                const scrolls = axis === 'y'
                    ? node.scrollHeight > node.clientHeight
                    : node.scrollWidth > node.clientWidth;

                if (/auto|scroll/.test(overflow) && scrolls) {
                    return node;
                }
            }

            node = (node as Element).assignedSlot ?? node.parentNode;
        }

        return null;
    }

    /** Speed to scroll at when the pointer sits within the edge zone, zero outside it. */
    private edgeStep(near: number, far: number, speed: number): number {
        const zone = CalendarGridComponent.EDGE_ZONE_PX;

        if (near < zone) {
            return -speed * Math.min(1, (zone - near) / zone);
        }

        if (far < zone) {
            return speed * Math.min(1, (zone - far) / zone);
        }

        return 0;
    }

    /** Scrolls while the pointer rests near a scrollport edge, keeping the block under it. */
    private updateAutoScroll(pointerX: number, pointerY: number): void {
        const scrollerY = this.dragScroller;
        const scrollerX = this.dragScrollerX;

        if (scrollerY) {
            const rect = scrollerY.getBoundingClientRect();
            this.autoScrollStep.y = this.edgeStep(
                pointerY - rect.top,
                rect.bottom - pointerY,
                CalendarGridComponent.EDGE_SPEED_PX,
            );
        } else {
            this.autoScrollStep.y = 0;
        }

        // Only week view overflows sideways; in day view there is nowhere to go.
        if (scrollerX && this.dragScrollMaxLeft > 0) {
            const rect = scrollerX.getBoundingClientRect();
            this.autoScrollStep.x = this.edgeStep(
                pointerX - rect.left,
                rect.right - pointerX,
                CalendarGridComponent.EDGE_SPEED_X_PX,
            );
        } else {
            this.autoScrollStep.x = 0;
        }

        if (this.autoScrollStep.x === 0 && this.autoScrollStep.y === 0) {
            this.stopAutoScroll();
            return;
        }

        if (!this.autoScrollFrame) {
            this.autoScrollFrame = requestAnimationFrame(() => this.stepAutoScroll());
        }
    }

    private stepAutoScroll(): void {
        this.autoScrollFrame = 0;
        const drag = this.pendingDrag;
        const idle = this.autoScrollStep.x === 0 && this.autoScrollStep.y === 0;

        if (!drag || !this.isDragging || idle) {
            return;
        }

        this.scrollUnderDrag(this.autoScrollStep.x, this.autoScrollStep.y);
        this.autoScrollFrame = requestAnimationFrame(() => this.stepAutoScroll());
    }

    /**
     * Scrolls the grid while a block is held, keeping the block under the finger.
     *
     * Shared by the two ways the grid moves during a drag -- the edge timer, and the
     * second finger. Both owe the block the same debt: the content slid, so the block
     * has to be offset by as much or it drifts away with the grid.
     */
    private scrollUnderDrag(dx: number, dy: number): boolean {
        const drag = this.pendingDrag;

        if (!drag || !this.isDragging) {
            return false;
        }

        let moved = false;

        // Measured rather than assumed: at either extreme the scroller clamps, and
        // compensating for a scroll that never happened would shear the block away.
        if (this.dragScroller && dy !== 0) {
            const before = this.dragScroller.scrollTop;
            this.dragScroller.scrollTop = before + dy;
            const delta = this.dragScroller.scrollTop - before;
            this.scrollCompensation.y += delta;
            moved ||= delta !== 0;
        }

        if (this.dragScrollerX && dx !== 0) {
            const before = this.dragScrollerX.scrollLeft;
            this.dragScrollerX.scrollLeft = Math.max(
                0,
                Math.min(this.dragScrollMaxLeft, before + dx),
            );
            const delta = this.dragScrollerX.scrollLeft - before;
            this.scrollCompensation.x += delta;
            moved ||= delta !== 0;
        }

        if (moved) {
            this.applyDragTransform(drag);
            this.refreshDragPreview(drag);
        }

        return moved;
    }

    private stopAutoScroll(): void {
        this.autoScrollStep = { x: 0, y: 0 };

        if (this.autoScrollFrame) {
            cancelAnimationFrame(this.autoScrollFrame);
            this.autoScrollFrame = 0;
        }
    }

    /**
     * Maps an element's top-left (page coords) onto the day column and 15-minute
     * step it sits over. Drag preview and drop both go through here so what the
     * block shows while moving is exactly what gets saved.
     */
    private resolveDropAt(elLeft: number, elTop: number): { dayIndex: number; top: number; start: Date } {
        const origin = this.dragColumnRect!;
        // Both origins were captured in page coords; auto-scrolling moves the grid under
        // them. Without the sideways half, every column scrolled past shifts the drop by
        // a whole day.
        const { x: scrolledX, y: scrolledY } = this.scrolledSinceDragStart();
        const relY = elTop - (this.dragOriginTop - scrolledY);
        const relX = elLeft - (origin.left - scrolledX);

        // Leave room for the block itself: CDK clamps it to the grid body, so a target
        // past the last hour would place it higher than the time it reports.
        const maxY = Math.max(
            0,
            (this.endHour() - this.startHour()) * this.hourPx() - this.dragHeight,
        );
        const top = quantizeStartY(Math.max(0, Math.min(maxY, relY)), this.hourPx());

        const dayIndex = Math.min(
            Math.max(Math.floor(relX / origin.width), 0),
            this.dates().length - 1,
        );

        return {
            dayIndex,
            top,
            start: dateFromY(this.dates()[dayIndex], top, this.startHour(), this.endHour(), this.hourPx()),
        };
    }

    /** How far the grid has scrolled under the drag, per axis. */
    private scrolledSinceDragStart(): { x: number; y: number } {
        return {
            x: (this.dragScrollerX?.scrollLeft ?? 0) - this.dragScrollStart.left,
            y: (this.dragScroller?.scrollTop ?? 0) - this.dragScrollStart.top,
        };
    }

    /**
     * The block itself follows the pointer so dragging stays smooth; only the time it
     * reports and the target outline quantise to the 15-minute step.
     */
    onEventDragMoved(ev: CdkDragMove): void {
        if (!this.dragColumnRect) {
            return;
        }

        this.dragDistance = { x: ev.distance.x, y: ev.distance.y };
        this.applyDragTransform(ev.source);
        this.refreshDragPreview(ev.source);

        // Not while a finger is scrolling. CDK emits a move for every touch on the
        // page -- the panning finger included, since it recomputes from the held one
        // and finds it still -- so re-arming here would undo the stand-down on the
        // frame after it, and the edge timer would pull against the finger.
        if (this.dragPanTouchId === -1) {
            this.updateAutoScroll(ev.pointerPosition.x, ev.pointerPosition.y);
        }
    }

    /**
     * CDK rewrites the transform from pointer travel alone on every move, which would
     * discard what auto-scrolling has scrolled past. Re-apply both together.
     */
    private applyDragTransform(drag: CdkDrag): void {
        const { x, y } = this.scrollCompensation;

        if (x === 0 && y === 0) {
            return;
        }

        const el = this.liveDragElement(drag);

        if (!el) {
            return;
        }

        el.style.transform =
            `translate3d(${this.dragDistance.x + x}px, ${this.dragDistance.y + y}px, 0)`;
    }

    /** Recomputes the reported time and target outline from where the block currently sits. */
    private refreshDragPreview(drag: CdkDrag): void {
        const event = drag.data?.event as CalendarEvent | undefined;

        if (!event || !this.dragColumnRect) {
            return;
        }

        const elRect = drag.element.nativeElement.getBoundingClientRect();
        const { dayIndex, top, start } = this.resolveDropAt(elRect.left, elRect.top);
        const durationMs = event.getEnd().getTime() - event.getStart().getTime();

        this.dragPreview.set({ eventId: event, start, end: new Date(start.getTime() + durationMs) });
        this.dropTarget.set({ day: this.dates()[dayIndex], top, height: elRect.height });
        this.cdr.markForCheck();
    }

    onEventDragEnded(ev: CdkDragEnd) {
        this.stopAutoScroll();
        const el = ev.source.element.nativeElement;
        const elRect = el.getBoundingClientRect();
        const { dayIndex, top, start } = this.resolveDropAt(elRect.left, elRect.top);

        // A drop onto the slot it came from saves nothing, so `events()` never re-emits
        // and a settled transform would hang until the backstop fired. Hand it straight
        // back to the layout instead.
        if (start.getTime() === this.dragPrevStart.getTime()) {
            ev.source.reset();
        } else {
            // Glide the short distance onto the slot instead of snapping there, then drop
            // the transform: the block is laid out from the event's own start, so leaving
            // it would keep the block hanging wherever it was released.
            this.settleInto(el, elRect, dayIndex, top, ev.source.data);
        }

        this.dragPreview.set(null);
        this.dropTarget.set(null);

        this.onEventDrop()(ev.source.data.event, this.dragPrevStart, start);

        this.swallowClickOn(ev.source.element.nativeElement);

        this.isDragging = false;
        // Dropping with the second finger still down: the next one to land is a pinch.
        this.dragPanTouchId = -1;
        this.pressedOnEvent = false;
        this.cdr.markForCheck();
    }

    /**
     * Scrolls today's column into view, leaving the sticky hour gutter clear. Does nothing
     * when the grid does not scroll sideways, when today is not in range, or when the
     * column is already fully visible.
     */
    private scrollToToday(): void {
        const container = this.containerRef.nativeElement;

        if (container.scrollWidth <= container.clientWidth + 1) {
            return;
        }

        const index = this.dates().findIndex((date) => this.isToday(date));

        if (index < 0) {
            return;
        }

        const labels = container.querySelectorAll<HTMLElement>('.grid-header .day-label');
        const label = labels[index];

        if (!label) {
            return;
        }

        const gutter = container.querySelector('.grid-header .time-label') as HTMLElement | null;
        const gutterWidth = gutter?.offsetWidth ?? 0;
        const containerLeft = container.getBoundingClientRect().left;
        const labelRect = label.getBoundingClientRect();
        const leftEdge = labelRect.left - containerLeft - gutterWidth;
        const rightEdge = labelRect.right - containerLeft - container.clientWidth;

        if (leftEdge >= 0 && rightEdge <= 0) {
            return;
        }

        // Today goes to the left edge rather than just far enough to be visible: the days
        // worth seeing are the ones still to come, not the one that has already passed.
        container.scrollLeft += leftEdge;
    }

    /** Scrolls whichever ancestor scrolls so the given hour sits at the top of the view. */
    private scrollToHour(hour: number): void {
        const index = Math.round(hour - this.startHour());
        const cell = this.headerCell?.nativeElement.children[index] as HTMLElement | undefined;

        if (!cell) {
            return;
        }

        // The day-name row is sticky, so without this margin it covers the hour we
        // just scrolled to.
        const header = this.containerRef.nativeElement.querySelector('.grid-header') as HTMLElement | null;
        cell.style.scrollMarginTop = `${header?.offsetHeight ?? 0}px`;
        cell.scrollIntoView({ block: 'start', behavior: 'auto' });
    }

    /**
     * Glides the released block onto its slot and holds it there. The transform is only
     * dropped once the saved booking comes back in `events()` — releasing it earlier
     * would re-lay the block out at its old time until the request lands, which reads
     * as the block jumping back a slot and then forward again.
     */
    private settleInto(
        el: HTMLElement,
        from: DOMRect,
        dayIndex: number,
        top: number,
        item?: PositionedEvent,
    ): void {
        const column = this.dragColumnRect!;
        // Blocks sharing an hour are laid out in lanes across the column, so settling on
        // the column's own left edge parks the block on top of its neighbour at the
        // wrong width until the save lands.
        const laneOffset = item && item.lanes > 1 ? (item.lane / item.lanes) * column.width : 0;
        const { x: scrolledX, y: scrolledY } = this.scrolledSinceDragStart();
        const targetLeft = column.left - scrolledX + dayIndex * column.width + laneOffset;
        const targetTop = this.dragOriginTop - scrolledY + top;
        const transform = getComputedStyle(el).transform;
        const current = new DOMMatrixReadOnly(transform === 'none' ? '' : transform);

        el.classList.add(CalendarGridComponent.SETTLING_CLASS);
        el.style.transform = `translate3d(${current.m41 + targetLeft - from.left}px, ${current.m42 + targetTop - from.top}px, 0)`;

        const drag = this.pendingDrag;
        this.pendingCommit = drag ? { el, drag } : null;

        window.clearTimeout(this.settleTimer);
        this.settleTimer = window.setTimeout(
            () => this.releaseSettled(),
            CalendarGridComponent.SETTLE_TIMEOUT_MS,
        );
    }

    /**
     * The element a drag still owns, or null once the template has replaced it.
     *
     * A drop saves, the save re-emits events(), and the template rebuilds the block --
     * destroying the CdkDrag that was being held. CDK nulls DragRef's root element on
     * destroy, so calling reset() on one of those throws on `null.style`, and the throw
     * takes change detection down with it: every booking vanishes until a reload.
     */
    private liveDragElement(drag: CdkDrag | undefined): HTMLElement | null {
        const el = drag?.element?.nativeElement ?? null;

        return el?.isConnected ? el : null;
    }

    /** reset() only while the drag still has an element; a destroyed one is already clean. */
    private resetDrag(drag: CdkDrag | undefined): void {
        if (!drag || !this.liveDragElement(drag)) {
            return;
        }

        try {
            drag.reset();
        } catch {
            // Destroyed between the check and the call.
        }
    }

    /** Hands layout back to the template. Synchronous so the new top is applied in the same paint. */
    private releaseSettled(): void {
        const pending = this.pendingCommit;
        if (!pending) {
            return;
        }

        this.pendingCommit = null;
        window.clearTimeout(this.settleTimer);
        pending.el.classList.remove(CalendarGridComponent.SETTLING_CLASS);
        pending.el.style.transform = '';
        this.resetDrag(pending.drag);
        this.cdr.markForCheck();
    }

    private positionedEventsByDay = computed(() => {
        const map = new Map<string, PositionedEvent[]>();
        for (const e of this.events()) {
            const s = e.getStart();
            const key = s.toDateString();
            const eDate = e.getEnd();
            const top = ((s.getHours() * 60 + s.getMinutes()) / 60 - this.startHour()) * this.hourPx();
            const height = ((eDate.getTime() - s.getTime()) / (1000 * 60 * 60)) * this.hourPx();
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

        this.nowLineTop = (minutesSinceStart / 60) * this.hourPx() + 20;
    }

    onSelectionStart(e: MouseEvent, day: Date) {
        if(this.isDragging || !this.allowRangeSelect()){
            return;
        }

        // A mousedown on a booking is the booking's own, not the start of a slot
        // selection. The bookings are projected into this column as siblings of the
        // hour cells, so their events bubble here; without this a click on one also
        // ran the slot path, and once that path stopped being a no-op it opened the
        // empty-slot card, which light-dismissed the booking's card a frame after it
        // appeared.
        //
        // Stated as "not a booking" rather than "is an empty cell": the column also
        // holds day-off overlays, highlights and drop targets, and requiring .cell
        // would silently drop the slot click anywhere those sit.
        if (e.target instanceof Element && e.target.closest('.event-wrapper, .event-anchor')) {
            return;
        }

        e.preventDefault();
        const el = e.currentTarget as HTMLElement;
        this.containerRect = el.getBoundingClientRect();

        const maxY = this.containerRect.height - this.headerOffset;
        const rawY = Math.max(0, Math.min(maxY, e.clientY - this.containerRect.top - this.headerOffset));

        this.startY = Math.max(0, Math.min(quantizeTapY(rawY, this.hourPx()), maxY));

        this.selectionTop = this.startY;
        this.selectionHeight = 0;
        this.selectionStart = dateFromY(day, this.startY, this.startHour(), this.endHour(), this.hourPx());

        this.moved = false;
        this.isSelecting = true;
        this.selectingDay = day;

        document.addEventListener('mousemove', this.boundMove);
        document.addEventListener('mouseup', this.boundUp);
    }

    /**
     * Grab of a block's bottom edge. The block keeps its start and follows the pointer
     * with its height, quantised to the same quarter-hour the grid snaps everything else
     * to, and never shorter than MIN_DURATION_MINUTES.
     *
     * Nothing is painted until the pointer has travelled RESIZE_THRESHOLD_PX, so a press
     * that turns out to be a tap leaves the block exactly as it was.
     */
    onEventResizeStart(event: CalendarEvent, day: Date, e: PointerEvent): void {
        const wrapper = (e.target as HTMLElement).closest(
            '.event-wrapper'
        ) as HTMLElement | null;

        if (!wrapper) {
            return;
        }

        // The block body is draggable; without this the grab would start a move instead.
        e.preventDefault();
        e.stopPropagation();

        const hourHeight = this.hourPx();
        const start = event.getStart();
        // Laid out the same way the template lays the block out, so the preview starts at
        // exactly the height already on screen. Reading it off the DOM instead would mix
        // the column's own coordinate space with the pointer's and jump on the first move.
        const topY =
            ((start.getHours() * 60 + start.getMinutes()) / 60 - this.startHour()) * hourHeight;

        this.resize = {
            event,
            el: wrapper,
            day,
            topY,
            bottomY: topY + ((event.getEnd().getTime() - start.getTime()) / 3_600_000) * hourHeight,
            startClientY: e.clientY,
            moved: false,
            oldEnd: event.getEnd(),
            newEnd: event.getEnd(),
        };

        wrapper.setPointerCapture?.(e.pointerId);
        document.addEventListener('pointermove', this.boundResizeMove);
        document.addEventListener('pointerup', this.boundResizeUp);
        document.addEventListener('pointercancel', this.boundResizeUp);
    }

    private onResizeMove(e: PointerEvent): void {
        const resize = this.resize;

        if (!resize) {
            return;
        }

        const travel = e.clientY - resize.startClientY;

        // A tap carries a pixel or two of travel with it. Previewing that would flash the
        // block down to its minimum and back for what the master meant as a press.
        if (!resize.moved && Math.abs(travel) < CalendarGridComponent.RESIZE_THRESHOLD_PX) {
            return;
        }

        e.preventDefault();
        resize.moved = true;

        const hourHeight = this.hourPx();
        const minHeight = (CalendarGridComponent.MIN_DURATION_MINUTES / 60) * hourHeight;
        const maxBottom = (this.endHour() - this.startHour()) * hourHeight;
        // Nearest quarter rather than the one above: `quantizeEndY` rounds a selection up
        // so it covers the slot being pointed at, but an edge being dragged should sit
        // where the finger is, not a quarter of an hour below it.
        const step = hourHeight / 4;
        const bottom = Math.min(
            maxBottom,
            Math.max(
                resize.topY + minHeight,
                Math.round((resize.bottomY + travel) / step) * step
            )
        );

        this.paintResize(resize, bottom - resize.topY);
        resize.newEnd = dateFromY(
            resize.day,
            bottom,
            this.startHour(),
            this.endHour(),
            hourHeight
        );

        // The block renders the previewed range, so the time updates as the edge moves.
        this.dragPreview.set({
            eventId: resize.event,
            start: resize.event.getStart(),
            end: resize.newEnd,
        });
    }

    private onResizeUp(): void {
        const resize = this.resize;
        document.removeEventListener('pointermove', this.boundResizeMove);
        document.removeEventListener('pointerup', this.boundResizeUp);
        document.removeEventListener('pointercancel', this.boundResizeUp);
        this.resize = null;

        if (!resize) {
            return;
        }

        if (!resize.moved || resize.newEnd.getTime() === resize.oldEnd.getTime()) {
            this.releaseResized({ el: resize.el, event: resize.event });
            return;
        }

        // Held at the length it was let go at — dropping the height here would snap the
        // block back to its old size for as long as the save takes and then grow again.
        this.pendingResize = {
            el: resize.el,
            event: resize.event,
            expectedEnd: resize.newEnd.getTime(),
        };
        window.clearTimeout(this.resizeTimer);
        this.resizeTimer = window.setTimeout(
            () => this.releaseResized(),
            CalendarGridComponent.SETTLE_TIMEOUT_MS,
        );

        // The block carries a click handler that opens the booking; without this the
        // resize ends with the booking's card over it.
        this.swallowClickOn(resize.el);

        this.onEventResize()(resize.event, resize.oldEnd, resize.newEnd);
    }

    /**
     * The wrapper is `height: unset !important` and the painted block takes its height
     * from the event component, so the preview height goes on the block itself.
     */
    private paintResize(resize: { el: HTMLElement }, height: number): void {
        const block = resize.el.querySelector('.event-block') as HTMLElement | null;
        (block ?? resize.el).style.setProperty('height', `${height}px`, 'important');
    }

    /**
     * Hands the height back to the template, once the saved length has come back.
     *
     * The template's own `[style.height.px]` writes into the same inline declaration the
     * preview overwrote, so clearing the property leaves the block with no height at all:
     * it drops to its min-height and stays a sliver until something else makes Angular
     * write that binding again. Putting the laid-out height back, in the shape the
     * template writes it, hands the block over without that gap.
     */
    private releaseResized(target?: { el: HTMLElement; event: CalendarEvent }): void {
        const pending = target ?? this.pendingResize;

        if (!pending) {
            return;
        }

        this.pendingResize = null;
        window.clearTimeout(this.resizeTimer);

        const { el, event } = pending;
        const laidOut =
            ((event.getEnd().getTime() - event.getStart().getTime()) / 3_600_000) * this.hourPx();
        const block = (el.querySelector('.event-block') as HTMLElement | null) ?? el;
        block.style.setProperty('height', `${laidOut}px`);

        this.dragPreview.set(null);
        this.cdr.markForCheck();
    }

    /**
     * Swallows only the synthetic click this gesture produces on this block. Armed for any
     * target it would eat an unrelated click, and a gesture that never produces one leaves
     * it armed for good.
     */
    private swallowClickOn(block: HTMLElement): void {
        const kill = (e: MouseEvent) => {
            if (e.target instanceof Node && block.contains(e.target)) {
                e.preventDefault();
                e.stopPropagation();
            }
        };
        document.addEventListener('click', kill, true);
        window.setTimeout(() => document.removeEventListener('click', kill, true));
    }

    private onDocumentUp(e: MouseEvent) {
        if (this.isSelecting && this.selectingDay) {
            if (this.moved) {
                // Clamped to the grid, not to working hours. Week view only knows one
                // pair of hours for all seven columns anyway, but the real point is that
                // a master books outside their own hours often enough — the app offers
                // "all slots" and conflict-override for exactly that — and silently
                // dragging their click forward to the first working hour hides it.
                const [start, end] = clampToRange(
                    this.selectingDay, this.selectionStart, this.selectionEnd, this.startHour(), this.endHour()
                );
                // Deferred past this pointer sequence: a host that answers by opening a
                // light-dismissing popover would otherwise have it closed by the very
                // pointerup that selected the range. The touch path is already async.
                this.announceRange(start, end);
            } else if(!this.isDragging) {
                const day = this.selectingDay;
                window.setTimeout(() => this.gridClick(e, day), 0);
            }
        }

        this.isSelecting = false;
        this.selectingDay = null;
        this.cdr.markForCheck();

        // Deliberately not clearing settleTimer here: CDK's mouseup runs first, so a block
        // that just settled would lose its backstop and hang if `events()` never re-emits.
        this.stopAutoScroll();
        document.removeEventListener('mousemove', this.boundMove);
        document.removeEventListener('mouseup', this.boundUp);
    }

    /** @see onDocumentUp for why this cannot run inside the pointerup. */
    private announceRange(start: Date, end: Date): void {
        window.setTimeout(() => this.onRangeSelect()(start, end), 0);
    }

    gridClick(e: MouseEvent, day: Date) {
        const y = e.clientY - this.containerRect.top - this.headerOffset;
        const hoursFrac = this.startHour() + y / this.hourPx();

        if (hoursFrac < this.startHour() || hoursFrac > this.endHour()) {
            return;
        }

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
        const endY = Math.max(0, Math.min(quantizeNearestY(rawY, this.hourPx()), maxY));

        let topY = this.startY;
        let height = endY - this.startY;
        if (height < 0) {
            topY = endY;
            height = -height;
        }

        this.selectionTop = topY;
        this.selectionHeight = height;

        this.selectionStart = dateFromY(this.selectingDay!, topY, this.startHour(), this.endHour(), this.hourPx());
        this.selectionEnd = dateFromY(this.selectingDay!, topY + height, this.startHour(), this.endHour(), this.hourPx());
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

    /** Two-finger pinch on the time axis. Capture phase, so it can stand the rest down. */
    private readonly boundPinchStart = (e: TouchEvent) => this.onPinchStart(e);
    private readonly boundPinchMove = (e: TouchEvent) => this.onPinchMove(e);
    private readonly boundPinchEnd = (e: TouchEvent) => this.onPinchEnd(e);
    private readonly boundGestureBlock = (e: Event) => {
        // iOS WKWebView ignores user-scalable=no; without this the page zooms instead.
        if (this.pinching()) {
            e.preventDefault();
        }
    };
    private pinchStartSpread = 0;
    private pinchStartScale = 1;
    /** Scale range for the current view, measured when the pinch starts. */
    private pinchBounds = { min: 1, max: 1 };
    /** One step per gesture: a ladder that ran twice would skip a view. */
    private ladderStepped = false;
    /**
     * Every finger currently on the grid, in the order they landed.
     *
     * Needed because the two gestures can be started in either order: the second
     * finger may arrive before CDK has promoted the press to a drag, and when the
     * drag does start there is no touch event to read the spare finger from.
     */
    private readonly touchPoints = new Map<number, { x: number; y: number }>();
    /** A finger is resting on a block, from before CDK calls it a drag. */
    private pressedOnEvent = false;
    /** The finger panning the grid under a held block; -1 when nobody is. */
    private dragPanTouchId = -1;
    private dragPanLastX = 0;
    private dragPanLastY = 0;
    private pinchAnchorMinute = 0;
    private pinchAnchorOffset = 0;
    /** The sideways half of the anchor: which day sat under the pinch, and where. */
    private pinchScrollerX: HTMLElement | null = null;
    private pinchAnchorDay = 0;
    private pinchAnchorOffsetX = 0;
    /** The sticky hour gutter, which the day columns start after. */
    private static readonly GUTTER_PX = 53;

    /**
     * How far the current view may be scaled.
     *
     * Week bottoms out where all seven days are on screen, which is the whole point
     * of zooming a week out -- carrying on past it only shrinks hours that were
     * already readable and reveals nothing, since the days are all there. The old
     * floor was the scale at which the whole 24 hours fitted vertically, which comes
     * much later and left the grid a grey wash before it gave way to the month.
     *
     * Measured off the scrollport rather than fixed: it depends on the device's
     * width, and on a tablet the week fits almost at once. Day has no range at all --
     * one column, and it is the top rung.
     */
    private zoomBoundsFor(): { min: number; max: number } {
        if (this.mode() !== CalendarView.WEEK) {
            return { min: 1, max: 1 };
        }

        const span = 7 * CalendarGridComponent.DAY_COL_BASE;
        const viewport =
            this.containerRef.nativeElement.clientWidth - CalendarGridComponent.GUTTER_PX;
        const fit = viewport > 0 ? viewport / span : 1;

        return {
            min: Math.min(1, Math.max(CalendarGridComponent.ZOOM_FLOOR, fit)),
            max: 1,
        };
    }

    /** Steps the view and ends the gesture; the grid it was scaling is about to go. */
    private stepLadder(direction: 'in' | 'out'): void {
        this.ladderStepped = true;
        this.pinching.set(false);
        this.pinchStartSpread = 0;
        this.viewZoom.emit(direction);
    }

    private pinchSpread(touches: TouchList): number {
        const [a, b] = [touches[0], touches[1]];

        return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    }

    private trackTouches(event: TouchEvent): void {
        for (let i = 0; i < event.changedTouches.length; i++) {
            const touch = event.changedTouches[i];

            if (event.type === 'touchend' || event.type === 'touchcancel') {
                this.touchPoints.delete(touch.identifier);
            } else {
                this.touchPoints.set(touch.identifier, { x: touch.clientX, y: touch.clientY });
            }
        }
    }

    private onPinchStart(event: TouchEvent): void {
        this.trackTouches(event);

        if (event.touches.length === 1) {
            const target = event.target as HTMLElement | null;
            this.pressedOnEvent = !!target?.closest?.('[cdkDrag]');
        }

        if (event.touches.length !== 2) {
            return;
        }

        // A second finger means two different things, and which one is settled by
        // whether a block is already in hand. Holding one: the first finger owns the
        // block and the second scrolls the grid under it, which is the only way to
        // reach an hour or a day that is off-screen without waiting on the edge timer.
        // Holding nothing: it is a pinch, and the time axis zooms.
        if (this.isDragging && this.pendingDrag) {
            this.startDragPan(event.changedTouches[0]);
            // The month peek and the week swipe listen on ancestors in the bubble phase.
            event.stopPropagation();
            return;
        }

        // A block is under the other finger but CDK has not called it a drag yet --
        // its press delay is still running. Zooming here would tear down a drag the
        // user is halfway into starting, and with the ladder in place that means the
        // whole view changes under them. Wait: onEventDragStarted picks the pan up.
        if (this.pressedOnEvent) {
            return;
        }

        const container = this.containerRef.nativeElement;
        this.pinchStartSpread = this.pinchSpread(event.touches);
        this.pinchStartScale = this.zoomScale();

        // Keep the minute under the pinch where it is, or the grid lurches away.
        const rect = container.getBoundingClientRect();
        const midY = (event.touches[0].clientY + event.touches[1].clientY) / 2;
        this.pinchAnchorOffset = midY - rect.top;
        this.pinchAnchorMinute =
            ((container.scrollTop + this.pinchAnchorOffset) / this.hourPx()) * 60;

        // Same trick on the other axis, or widening the columns walks the week sideways
        // out from under the fingers.
        this.pinchScrollerX = this.findScrollParent(container, 'x');

        if (this.pinchScrollerX) {
            const rectX = this.pinchScrollerX.getBoundingClientRect();
            const midX = (event.touches[0].clientX + event.touches[1].clientX) / 2;
            this.pinchAnchorOffsetX = midX - rectX.left;
            this.pinchAnchorDay =
                (this.pinchScrollerX.scrollLeft + this.pinchAnchorOffsetX - CalendarGridComponent.GUTTER_PX)
                / this.dayPx();
        }

        this.pinchBounds = this.zoomBoundsFor();
        this.ladderStepped = false;

        this.pinching.set(true);
        // Everything else measured its geometry against the old hour height.
        this.cancelMobileSelections();
        this.stopAutoScroll();
        this.resetDrag(this.pendingDrag);
        this.isDragging = false;
        this.isSelecting = false;

        // The month peek and the week swipe listen on ancestors in the bubble phase.
        event.stopPropagation();
    }

    private onPinchMove(event: TouchEvent): void {
        this.trackTouches(event);

        if (this.dragPanTouchId !== -1) {
            this.moveDragPan(event);
            return;
        }

        if (!this.pinching()) {
            return;
        }

        if (event.touches.length < 2) {
            this.onPinchEnd(event);
            return;
        }

        event.stopPropagation();

        if (event.cancelable) {
            event.preventDefault();
        }

        const spread = this.pinchSpread(event.touches);

        if (this.pinchStartSpread <= 0) {
            return;
        }

        // What the fingers are asking for, before the view's range has its say.
        const wanted = this.pinchStartScale * (spread / this.pinchStartSpread);
        const { min, max } = this.pinchBounds;

        if (!this.ladderStepped) {
            // Day is the top rung, so spreading there asks for something that does not
            // exist; every other overshoot is a request for the neighbouring view.
            if (wanted > max * CalendarGridComponent.LADDER_IN && this.mode() !== CalendarView.DAY) {
                this.stepLadder('in');
                return;
            }

            if (wanted < min * CalendarGridComponent.LADDER_OUT) {
                this.stepLadder('out');
                return;
            }
        }

        const next = Math.min(max, Math.max(min, wanted));

        if (next === this.zoomScale()) {
            return;
        }

        this.zoomScale.set(next);
        this.cdr.detectChanges();

        // Same frame as the resize, or the anchored minute visibly jumps.
        const container = this.containerRef.nativeElement;
        container.scrollTop =
            (this.pinchAnchorMinute / 60) * this.hourPx() - this.pinchAnchorOffset;

        if (this.pinchScrollerX) {
            this.pinchScrollerX.scrollLeft =
                this.pinchAnchorDay * this.dayPx()
                + CalendarGridComponent.GUTTER_PX
                - this.pinchAnchorOffsetX;
        }
    }

    private findTouch(touches: TouchList, id: number): Touch | null {
        for (let i = 0; i < touches.length; i++) {
            if (touches[i].identifier === id) {
                return touches[i];
            }
        }

        return null;
    }

    /**
     * Hands the grid's scrolling to one finger while another holds a block.
     *
     * Takes the touch rather than the event because it is reached two ways: a second
     * finger landing during a drag, and a drag starting while a second finger is
     * already down. CDK tracks touches[0] for the block, so the spare finger is
     * whichever one did not land first.
     */
    private startDragPan(touch: Touch | undefined): void {
        if (!touch) {
            return;
        }

        this.dragPanTouchId = touch.identifier;
        this.dragPanLastX = touch.clientX;
        this.dragPanLastY = touch.clientY;

        // The edge timer is driven by the held finger, which is now parked. Leaving it
        // running would add its own scroll on top of the one being asked for.
        this.stopAutoScroll();
    }

    private moveDragPan(event: TouchEvent): void {
        const touch = this.findTouch(event.touches, this.dragPanTouchId);

        if (!touch || !this.isDragging) {
            this.dragPanTouchId = -1;
            return;
        }

        // The week swipe and the month peek listen on ancestors; a scroll inside the
        // grid is not a request to leave it.
        event.stopPropagation();

        if (event.cancelable) {
            event.preventDefault();
        }

        // Negated: content follows the finger, as it does in any scrollport.
        const dx = this.dragPanLastX - touch.clientX;
        const dy = this.dragPanLastY - touch.clientY;

        this.dragPanLastX = touch.clientX;
        this.dragPanLastY = touch.clientY;

        this.scrollUnderDrag(dx, dy);
    }

    private onPinchEnd(event: TouchEvent): void {
        this.trackTouches(event);

        if (!event.touches.length) {
            this.pressedOnEvent = false;
        }

        if (this.dragPanTouchId !== -1) {
            // Only the panning finger lifting ends it: the other one is still holding
            // the block, and the drag has to survive for CDK to drop it.
            if (!this.findTouch(event.touches, this.dragPanTouchId)) {
                this.dragPanTouchId = -1;
            }

            return;
        }

        if (!this.pinching() || event.touches.length >= 2) {
            return;
        }

        this.pinching.set(false);
        this.pinchStartSpread = 0;
        this.updateNowLine();
        this.cdr.markForCheck();
    }

    ngAfterViewInit() {
        const container = this.containerRef.nativeElement;
        container.addEventListener('touchstart', this.boundPinchStart, { capture: true, passive: true });
        container.addEventListener('touchmove', this.boundPinchMove, { capture: true, passive: false });
        container.addEventListener('touchend', this.boundPinchEnd, { capture: true, passive: true });
        container.addEventListener('touchcancel', this.boundPinchEnd, { capture: true, passive: true });
        container.addEventListener('gesturestart', this.boundGestureBlock, { passive: false });

        setTimeout(() => {
            this.updateNowLine();
            this.cdr.detectChanges();
        }, 0);

        this.headerOffset = 0;
    }

    ngOnDestroy() {
        const container = this.containerRef.nativeElement;
        container.removeEventListener('touchstart', this.boundPinchStart, { capture: true });
        container.removeEventListener('touchmove', this.boundPinchMove, { capture: true });
        container.removeEventListener('touchend', this.boundPinchEnd, { capture: true });
        container.removeEventListener('touchcancel', this.boundPinchEnd, { capture: true });
        container.removeEventListener('gesturestart', this.boundGestureBlock);

        this.timerLine?.unsubscribe();
        document.removeEventListener('mousemove', this.boundMove);
        document.removeEventListener('mouseup', this.boundUp);
        // Swiping to another day tears the grid down mid-grab; the listeners outlive it
        // otherwise and keep resizing a block that is no longer on screen.
        document.removeEventListener('pointermove', this.boundResizeMove);
        document.removeEventListener('pointerup', this.boundResizeUp);
        document.removeEventListener('pointercancel', this.boundResizeUp);
        window.clearTimeout(this.resizeTimer);
    }

    protected Date = Date;
    protected readonly CalendarView = CalendarView;
    protected readonly isFullDayOff = isFullDayOff;
    protected readonly isPastDate = isPastDate;
}
