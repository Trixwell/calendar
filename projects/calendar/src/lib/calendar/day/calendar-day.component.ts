import {ChangeDetectionStrategy, Component, computed, inject, input, Input, model, output, ViewChild, WritableSignal} from '@angular/core';
import {DatePipe} from "@angular/common";
import {MasterTask} from "../core/entity";
import {CalendarEvent} from "../../contracts/calendar-event";
import {format, isSameDay} from "date-fns";
import {CalendarDayHours} from "../../contracts/calendar-user-context";
import {CalendarGridComponent} from "../core/components/grid/calendar-grid.component";
import {CalendarEventComponent} from "../core/components/event/calendar-event.component";
import {User} from "../core/entity";
import {getColor, getDayOffComment, isFullDayOff, isTimeOffBlock, scheduleBlocksFor, ScheduleBlockKind} from "../../util/util";
import {CalendarView} from "../core/entity";
import {CalendarLocale} from "../../i18n/calendar-locale";
import {CALENDAR_VIEWPORT} from "../../providers/calendar-viewport.provider";
import {RecordsSummaryComponent} from "../core/components/records-summary/records-summary.component";
import {CdkDrag} from "@angular/cdk/drag-drop";

@Component({
  selector: 'app-calendar-day',
    imports: [
        CalendarGridComponent,
        CalendarEventComponent,
        RecordsSummaryComponent,
        CdkDrag,
        DatePipe,
    ],
  templateUrl: './calendar-day.component.html',
  styleUrl: './calendar-day.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CalendarDayComponent {
    @Input() day!: WritableSignal<Date>;
    taskList = input<MasterTask[]>([]);
    user = input.required<User>();
    selectedDays = model<Date[]>([]);
    eventOpen = output<{ task: MasterTask; date: Date; anchor: HTMLElement }>();

    /** Pinched past the end of this view's range; the calendar owns which view follows. */
    viewZoom = output<'in' | 'out'>();

    /** A press has to settle before it becomes a drag, or scrolling the day would move a booking. */
    readonly dragStartDelay = { touch: 50, mouse: 0 };

    onEventDrop = input<(task: MasterTask, oldStart: Date, newStart: Date) => void>(() => {});
    onEventResize = input<(task: MasterTask, oldEnd: Date, newEnd: Date) => void>(() => {});
    onEventDragStart = input<(task: MasterTask) => void>(() => {});

    handleEventDragStart = (event: CalendarEvent): void => {
        this.onEventDragStart()(event as MasterTask);
    };

    handleEventResize = (event: CalendarEvent, oldEnd: Date, newEnd: Date): void => {
        this.onEventResize()(event as MasterTask, oldEnd, newEnd);
    };

    handleEventDrop = (event: CalendarEvent, oldStart: Date, newStart: Date): void => {
        this.onEventDrop()(event as MasterTask, oldStart, newStart);
    };

    /** Snapped slot outline under the cursor. */
    dropTargetFor(day: Date): { top: number; height: number } | null {
        const target = this.calendarGrid?.dropTarget();

        return target && isSameDay(target.day, day) ? target : null;
    }

    /** Snapped times for the block being dragged; null for every other event. */
    dragPreviewFor(event: CalendarEvent): { start: Date; end: Date } | null {
        const preview = this.calendarGrid?.dragPreview();

        return preview && preview.eventId === event ? preview : null;
    }

    todaySchedule = computed<CalendarDayHours | null>(() => {
        const hours = this.user().getDayHours(this.day());
        return hours?.isWorkingDay && hours.endMinutes > hours.startMinutes ? hours : null;
    });
    isMobile;

    private readonly viewport = inject(CALENDAR_VIEWPORT);
    protected readonly locale = inject(CalendarLocale);
    protected readonly labels = this.locale.labels;

    constructor() {
        this.isMobile = this.viewport.isMobile;
    }

    dayTaskList = computed(() => {
        const d = this.day();
        return this.taskList().filter(t => t.getStart().toDateString() === d.toDateString());
    });

    onEventClick = (event: CalendarEvent, date: Date, mouseEvent: MouseEvent): void => {
        this.eventOpen.emit({ task: event as MasterTask, date, anchor: mouseEvent.currentTarget as HTMLElement });
    };

    onSlotClick = input<(date: Date) => void>(() => {});
    /** Off for a read-only calendar; see the grid's own input. */
    allowRangeSelect = input(true);
    onDayHeader = input<(date: Date) => void>((date: Date) => this.day.set(date));
    onRangeSelect = input<(start: Date, end: Date) => void>(() => {});

    /**
     * The same shading the week draws, which this view never had.
     *
     * It used to bail the moment the day had any schedule at all, so a master with
     * hours of 09:00-18:00 saw nothing marking the night on either side -- only a
     * day with *no* schedule got a block, and then the whole column as one. Out of
     * hours is out of hours at every zoom and in every view.
     */
    scheduleBlocks(day: Date): { top: number; height: number; kind: ScheduleBlockKind }[] {
        const gridEnd = this.endHourOf() * 60;
        const workEnd = this.todaySchedule()?.endMinutes ?? gridEnd;

        return scheduleBlocksFor(
            this.user().getDayHours(day), day, this.startHourOf() * 60, workEnd, gridEnd,
            this.calendarGrid?.hourPx() ?? this.hourHeightPx(),
            this.taskList(), format(day, 'yyyy-MM-dd') in this.user().dayHoursOverrides(),
        );
    }

    /**
     * Where the grid should open: the working day, or the earliest booking if one sits
     * before it — an early task the master cannot see is worse than scrolling up.
     */
    focusHour(): number {
        const schedule = this.todaySchedule();
        const workStart = schedule ? Math.floor(schedule.startMinutes / 60) : 8;
        const visible = new Set([this.day()].map((day) => day.toDateString()));

        return this.taskList().reduce((earliest, task) => {
            const start = task.getStart();

            return visible.has(start.toDateString())
                ? Math.min(earliest, start.getHours())
                : earliest;
        }, workStart);
    }

    /**
     * Row height for one hour. Taller than the old 60 so short bookings still read as
     * a block rather than a hairline — a 20-minute visit is 20px at 60.
     */
    @ViewChild(CalendarGridComponent) calendarGrid!: CalendarGridComponent;

    highlightRange = input<{ start: Date; end: Date } | null>(null);

    /** The marked slot, only for the column it falls in. */
    highlightFor(day: Date): { top: number; height: number } | null {
        const band = this.calendarGrid?.highlight();

        return band && isSameDay(band.day, day) ? band : null;
    }

    hourHeightPx(): number {
        return this.isMobile() ? 110 : 120;
    }

    startHourOf(): number {
        return 0;
    }

    endHourOf(): number {
        return 24;
    }

    /** @deprecated fallback for events without their own color once `event.getColor()` is populated */
    resolveColor(event: CalendarEvent): string {
        return event.getColor() ?? getColor(event as MasterTask, this.user());
    }

    protected readonly CalendarView = CalendarView;
    protected readonly isFullDayOff = isFullDayOff;
    protected readonly getDayOffComment = getDayOffComment;
    protected readonly isTimeOffBlock = isTimeOffBlock;
}
