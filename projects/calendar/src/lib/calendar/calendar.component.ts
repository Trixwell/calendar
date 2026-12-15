import {
    ChangeDetectionStrategy, ChangeDetectorRef, computed,
    Component, DestroyRef, effect, untracked,
    inject, input,
    Input, model, OnInit, output,
    signal,
    ViewChild,
    ViewEncapsulation, WritableSignal
} from '@angular/core';
import {takeUntilDestroyed, toObservable} from "@angular/core/rxjs-interop";
import {catchError, distinctUntilChanged, EMPTY, forkJoin, map, merge, of, Subject, switchMap, tap} from "rxjs";
import {MasterTask} from "./core/entity";
import {FormsModule} from "@angular/forms";
import {MatSnackBar} from "@angular/material/snack-bar";
import {MatButtonToggle, MatButtonToggleGroup} from "@angular/material/button-toggle";
import {MatButtonModule} from "@angular/material/button";
import {CalendarYearComponent} from "./year/calendar-year.component";
import {CalendarDayComponent} from "./day/calendar-day.component";
import {ToggleDateBarComponent} from "./core/components/toggle-date-bar/toggle-date-bar.component";
import {User} from "./core/entity";
import {addDays, endOfDay, endOfMonth, endOfWeek, endOfYear, format, startOfDay, startOfMonth, startOfWeek, startOfYear} from "date-fns";
import {CalendarWeekComponent} from "./week/calendar-week.component";
import {CalendarMonthComponent} from "./month/calendar-month.component";
import {CalendarView} from "./core/entity";
import {MatFormField} from "@angular/material/input";
import {MatOption} from "@angular/material/core";
import {MatSelect} from "@angular/material/select";
import {CALENDAR_DATA} from "../providers/calendar-data.provider";
import {CalendarDayHours} from "../contracts/calendar-user-context";
import {CALENDAR_USER} from "../providers/calendar-user.provider";
import {CALENDAR_VIEWPORT} from "../providers/calendar-viewport.provider";
import {DatePickerModalComponent} from "./core/components/modal/date-picker-modal/date-picker-modal.component";
import {shiftMonthRange} from "../util/util";
import {CalendarLocale} from "../i18n/calendar-locale";

/** Matches mobile-range-selection's DEFAULT_RANGE_MS, so both paths open the same box. */
const SLOT_CLICK_RANGE_MS = 60 * 60 * 1000;

@Component({
    host: { '[class.calendar--fill]': 'fillHeight()' },
    selector: 'app-calendar',
    imports: [
        FormsModule,
        MatButtonToggleGroup,
        MatButtonToggle,
        CalendarYearComponent,
        CalendarDayComponent,
        ToggleDateBarComponent,
        CalendarWeekComponent,
        CalendarMonthComponent,
        MatFormField,
        MatOption,
        MatSelect,
        MatButtonModule,
        DatePickerModalComponent,
    ],
    templateUrl: './calendar.component.html',
    styleUrl: './calendar.component.scss',
    encapsulation: ViewEncapsulation.None,
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CalendarComponent implements OnInit{
    @Input() start_date: Date = new Date(new Date().getFullYear(), 0, 1);
    @Input() end_date: Date = new Date(new Date().getFullYear(), 11, 31, 23, 59, 59, 999);
    showYearView = input<boolean>(true);
    /** lets a host that can't rely on in-flow/sticky positioning (e.g. nested in an Ionic ion-content) render its own pinned confirm bar instead */
    hideSelectionFooter = input<boolean>(false);
    day:        WritableSignal<Date> = signal<Date>(new Date());

    task_list: WritableSignal<MasterTask[]> = signal<MasterTask[]>([]);
    year: WritableSignal<number | null> = signal<number | null>(null);
    view: WritableSignal<CalendarView> = signal<CalendarView>(CalendarView.YEAR);
    user: User | null = null;
    private loadedDayHoursOverrides: Record<string, CalendarDayHours | null> = {};
    isMobile;

    daySelectionMode = model<boolean>(false);
    selectedDays = model<Date[]>([]);
    daysConfirmed = output<Date[]>();
    dateSelected = output<Date>();
    rangeSelected = output<{ start: Date; end: Date }>();
    eventOpen = output<{ task: MasterTask; date: Date; anchor: HTMLElement }>();
    moreOpen = output<{ task: MasterTask; date: Date; anchor: HTMLElement }>();

    /** A day cell was tapped in month view, with the cell to anchor a panel against. */
    dayOpen = output<{ date: Date; anchor: HTMLElement }>();
    iconClick = output<void>();

    @ViewChild('datePicker') datePickerModal!: DatePickerModalComponent;

    private readonly calendarData = inject(CALENDAR_DATA);
    private readonly userProvider = inject(CALENDAR_USER);
    private readonly viewport = inject(CALENDAR_VIEWPORT);
    private readonly reload$ = new Subject<void>();
    protected readonly labels = inject(CalendarLocale).labels;

    constructor(
        protected snackBar: MatSnackBar,
        private cdr: ChangeDetectorRef,
        private destroyRef: DestroyRef,
    ) {
        this.year.set(new Date().getFullYear());

        this.userProvider.profile$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((user) => {
            // CALENDAR_USER now speaks the general CalendarUserContext contract, but this
            // component's own views (day/week/month) still render booking-domain fields
            // (categories, task types) that only exist on the concrete User class. Every
            // provider actually wired up for this component supplies a real User instance.
            this.user = user as User | null;
            this.user?.dayHoursOverrides.set(this.loadedDayHoursOverrides);
            this.cdr.markForCheck();
        });

        effect(() => {
            const day = this.day();
            if (this.view() === CalendarView.YEAR) return;
            untracked(() => {
                if (this.year() !== day.getFullYear()) this.year.set(day.getFullYear());
            });
        });

        merge(
            toObservable(this.visibleRange).pipe(
                distinctUntilChanged((a, b) => a.start.getTime() === b.start.getTime() && a.end.getTime() === b.end.getTime()),
            ),
            this.reload$.pipe(map(() => this.visibleRange())),
        ).pipe(
            tap(({start, end}) => {
                this.start_date = start;
                this.end_date = end;
                this.cdr.markForCheck();
            }),
            switchMap(({start, end}) => {
                const startISO = format(start, "yyyy-MM-dd'T'HH:mm:ss");
                const endISO = format(end, "yyyy-MM-dd'T'HH:mm:ss");
                const overrides$ = this.calendarData.getDayHoursOverrides?.(startISO, endISO) ?? of({});

                return forkJoin({
                    tasks: this.calendarData.getTasks(startISO, endISO),
                    overrides: overrides$.pipe(catchError(() => of(null))),
                }).pipe(
                    map(loaded => ({...loaded, start, end})),
                    catchError(() => EMPTY),
                );
            }),
            takeUntilDestroyed(this.destroyRef),
        ).subscribe(({tasks, overrides, start, end}) => {
            this.task_list.set(tasks as MasterTask[]);
            if (overrides) {
                const firstKey = format(start, 'yyyy-MM-dd');
                const lastKey = format(end, 'yyyy-MM-dd');
                const outsideRange = Object.entries(this.loadedDayHoursOverrides)
                    .filter(([key]) => key < firstKey || key > lastKey);
                this.loadedDayHoursOverrides = {...Object.fromEntries(outsideRange), ...overrides};
                this.user?.dayHoursOverrides.set(this.loadedDayHoursOverrides);
            }
            this.cdr.markForCheck();
        });

        this.isMobile = this.viewport.isMobile;
    }

    ngOnInit(): void {
        this.setView();
    }

    generateCalendar(): void {
        this.reload$.next();
    }

    dayDbClick = (date: Date) => {
        this.day.set(date);
        this.view.set(CalendarView.DAY);
    };

    shiftMonth(delta: number): void {
        const {start} = shiftMonthRange(this.day(), delta);

        this.day.set(start);
    }

    /** Slot to keep marked on the grid, e.g. while its action popover is open. */
    highlightRange = input<{ start: Date; end: Date } | null>(null);

    /** Drag-drop reschedule from the week grid; MasterTask, its previous start, and the snapped new start. */
    onEventDrop = input<(task: MasterTask, oldStart: Date, newStart: Date) => void>(() => {});
    onEventResize = input<(task: MasterTask, oldEnd: Date, newEnd: Date) => void>(() => {});
    /** Fires when a press becomes a drag, before anything has moved. */
    onEventDragStart = input<(task: MasterTask) => void>(() => {});

    /**
     * Bound the calendar to its parent's height and hand the vertical scroll to the grid,
     * so the toolbar, the date bar and the day header stay pinned above it. Phones do this
     * unconditionally; anything wider has to ask, because a page that scrolls the whole
     * calendar is the right behaviour for an embedded one.
     */
    fillHeight = input(false);

    /** Off for a read-only calendar -- a viewer who cannot create anything should
     * not be offered "Drag to select a time range". */
    allowRangeSelect = input(true);

    onRangeSelect = (start: Date, end: Date) => {
        this.rangeSelected.emit({start, end});
    };

    /**
     * A click on an empty slot is an hour-long range.
     *
     * The grid has always offered onSlotClick, and the week and day views have always
     * passed it down, but nothing was ever wired to it here -- so a click fell into the
     * default no-op and the only way to reach a slot was to drag a range across it.
     * That is fine with a mouse and useless on a tablet, which is a touch device wider
     * than the 768px the mobile path is gated on: taps there went to neither path.
     *
     * An hour matches the box a tap opens on a phone, so the same click produces the
     * same range at every width, and the host sees the rangeSelected it already handles.
     */
    onSlotClick = (start: Date) => {
        this.onRangeSelect(start, new Date(start.getTime() + SLOT_CLICK_RANGE_MS));
    };

    enterDaySelectionMode(): void {
        this.selectedDays.set([]);
        this.daySelectionMode.set(true);
    }

    onDaySelectionRequested(date: Date): void {
        this.selectedDays.set([date]);
        this.daySelectionMode.set(true);
    }

    cancelDaySelection(): void {
        this.daySelectionMode.set(false);
        this.selectedDays.set([]);
    }

    confirmDaySelection(): void {
        this.daysConfirmed.emit(this.selectedDays());
    }

    onEventOpen = (payload: { task: MasterTask; date: Date; anchor: HTMLElement }): void => {
        this.eventOpen.emit(payload);
    };

    onMoreOpen = (payload: { task: MasterTask; date: Date; anchor: HTMLElement }): void => {
        this.moreOpen.emit(payload);
    };

    setView(view?: CalendarView){
        if(!view){
            const stored = localStorage.getItem('calendarView') as CalendarView | null;
            const isKnown = !!stored && Object.values(CalendarView).includes(stored);

            if (!this.showYearView() && (!isKnown || stored === CalendarView.YEAR)) {
                this.setView(CalendarView.MONTH);
                return;
            }

            this.setView(isKnown ? stored! : CalendarView.YEAR);
            return;
        }

        if (view === CalendarView.YEAR && !this.showYearView()) {
            view = CalendarView.MONTH;
        }

        localStorage.setItem('calendarView', view);
        this.view.set(view);
        this.selectedDays.set([]);

        return this;
    }

    /**
     * Coarsest to finest. Year is deliberately absent: it is reached from the month
     * header, is not a zoom of anything, and is hidden entirely on some hosts.
     */
    private static readonly ZOOM_LADDER = [CalendarView.MONTH, CalendarView.WEEK, CalendarView.DAY];

    /**
     * One rung per pinch. Goes through setView so the stored preference and the view
     * dropdown follow the gesture -- a zoom that left those behind would be undone by
     * the next visit to the page.
     */
    stepView(direction: 'in' | 'out'): void {
        const ladder = CalendarComponent.ZOOM_LADDER;
        const at = ladder.indexOf(this.view());

        if (at === -1) {
            return;
        }

        const next = ladder[at + (direction === 'in' ? 1 : -1)];

        // The ends of the ladder: nothing finer than a day, nothing coarser than a month.
        if (next) {
            this.setView(next);
        }
    }

    onCalendarIconClick(): void {
        if (this.isMobile()) {
            this.datePickerModal.open();
        } else {
            this.iconClick.emit();
        }
    }

    onDateChosen(date: Date): void {
        this.day.set(date);
        this.view.set(CalendarView.DAY);
        this.dateSelected.emit(date);
    }

    onWeekDayHeader = (date: Date) => {
        this.dateSelected.emit(date);
    };

    onAdjustDaysRequested(): void {
        this.view.set(CalendarView.MONTH);
        this.daySelectionMode.set(true);
        this.selectedDays.set([]);
    }

    private readonly weekStartsOn = inject(CalendarLocale).weekStartsOn;

    weekStart = computed(() => startOfWeek(this.day(), { weekStartsOn: this.weekStartsOn }));

    weekEnd = computed(() => addDays(this.weekStart(), 6));

    visibleRange = computed(() => {
        const day = this.day();
        const weekStartsOn = this.weekStartsOn;

        switch (this.view()) {
            case CalendarView.DAY:
                return {start: startOfDay(day), end: endOfDay(day)};
            case CalendarView.WEEK:
                return {start: startOfDay(this.weekStart()), end: endOfDay(this.weekEnd())};
            case CalendarView.MONTH:
                return {
                    start: startOfWeek(startOfMonth(day), {weekStartsOn}),
                    end: endOfWeek(endOfMonth(day), {weekStartsOn}),
                };
            default: {
                const year = new Date(this.year() ?? day.getFullYear(), 0, 1);
                return {start: startOfYear(year), end: endOfYear(year)};
            }
        }
    });

    monthStart = computed(() => startOfMonth(this.day()));

    monthEnd = computed(() => {
        const end = endOfMonth(this.day());
        end.setHours(23, 59, 59, 999);
        return end;
    });

    eventsByDay = computed(() => {
        const map = new Map<string, MasterTask[]>();
        for (const t of this.task_list()) {
            const k = format(t.getStart(), 'yyyy-MM-dd');
            if (!map.has(k)) map.set(k, []);
            map.get(k)!.push(t);
        }
        return map;
    });

    protected readonly CalendarView = CalendarView;
}
