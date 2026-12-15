import {ChangeDetectionStrategy, Component, computed, inject, input, model, output, ViewChild} from '@angular/core';
import {MasterTask} from "../core/entity";
import {User} from "../core/entity";
import {CalendarEvent} from "../../contracts/calendar-event";
import {format, isSameDay} from "date-fns";
import {CalendarDayHours} from "../../contracts/calendar-user-context";
import {CalendarEventComponent} from "../core/components/event/calendar-event.component";
import {CalendarGridComponent} from "../core/components/grid/calendar-grid.component";
import {CdkDrag} from "@angular/cdk/drag-drop";
import {getColor, getDayOffComment, isFullDayOff, isTimeOffBlock, scheduleBlocksFor, ScheduleBlockKind} from "../../util/util";
import {CalendarView} from "../core/entity";
import {CalendarLocale} from "../../i18n/calendar-locale";
import {CALENDAR_VIEWPORT} from "../../providers/calendar-viewport.provider";
import {RecordsSummaryComponent} from "../core/components/records-summary/records-summary.component";

@Component({
  selector: 'app-calendar-week',
    imports: [
        CalendarEventComponent,
        CalendarGridComponent,
        CdkDrag,
        RecordsSummaryComponent,
    ],
  templateUrl: './calendar-week.component.html',
  styleUrl: './calendar-week.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CalendarWeekComponent {
    taskList = input<MasterTask[]>([]);
    user = input.required<User>();
    startDate = input<Date>(new Date());
    endDate = input<Date>(new Date());
    selectedDays = model<Date[]>([]);
    eventOpen = output<{ task: MasterTask; date: Date; anchor: HTMLElement }>();

    /** Pinched past the end of this view's range; the calendar owns which view follows. */
    viewZoom = output<'in' | 'out'>();
    isMobile;

    @ViewChild(CalendarGridComponent) calendarGrid!: CalendarGridComponent;

    todaySchedule = computed<CalendarDayHours | null>(() => {
        const user = this.user();
        let start: number | null = null;
        let end: number | null = null;

        for (const day of this.weekDays()) {
            const hours = user.getDayHours(day);
            if (!hours?.isWorkingDay || hours.endMinutes <= hours.startMinutes) continue;
            start = start === null ? hours.startMinutes : Math.min(start, hours.startMinutes);
            end = end === null ? hours.endMinutes : Math.max(end, hours.endMinutes);
        }

        return start === null || end === null ? null : {isWorkingDay: true, startMinutes: start, endMinutes: end};
    });

    private readonly viewport = inject(CALENDAR_VIEWPORT);
    protected readonly locale = inject(CalendarLocale);
    protected readonly labels = this.locale.labels;

    constructor() {
        this.isMobile = this.viewport.isMobile;
    }

    weekDays = computed(() => {
        const days: Date[] = [];
        const end = this.endDate();

        for (let d = new Date(this.startDate()); d <= end; d.setDate(d.getDate() + 1)) {
            days.push(new Date(d));
        }

        return days;
    });

    periodTaskList = computed(() => {
        const start = this.startDate().getTime();
        const end = this.endDate().getTime();
        return this.taskList().filter(t => {
            const time = t.getStart().getTime();
            return time >= start && time <= end;
        });
    });

    onEventClick = (event: CalendarEvent, date: Date, mouseEvent: MouseEvent): void => {
        this.eventOpen.emit({ task: event as MasterTask, date, anchor: mouseEvent.currentTarget as HTMLElement });
    };

    handleEventDrop = (event: CalendarEvent, oldStart: Date, newStart: Date): void => {
        this.onEventDrop()(event as MasterTask, oldStart, newStart);
    };

    onSlotClick = input<(date: Date) => void>(() => {});
    /** Off for a read-only calendar; see the grid's own input. */
    allowRangeSelect = input(true);
    onEventDrop = input<(task: MasterTask, oldStart: Date, newStart: Date) => void>(() => {});
    onEventResize = input<(task: MasterTask, oldEnd: Date, newEnd: Date) => void>(() => {});
    onEventDragStart = input<(task: MasterTask) => void>(() => {});

    handleEventDragStart = (event: CalendarEvent): void => {
        this.onEventDragStart()(event as MasterTask);
    };

    handleEventResize = (event: CalendarEvent, oldEnd: Date, newEnd: Date): void => {
        this.onEventResize()(event as MasterTask, oldEnd, newEnd);
    };
    onDayHeader = input<(date: Date) => void>(() => {});
    onRangeSelect = input<(start: Date, end: Date) => void>(() => {});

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
        const visible = new Set(this.weekDays().map((day) => day.toDateString()));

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
    /** A touch swipe has to scroll the grid; only a deliberate hold starts a drag. */
    readonly dragStartDelay = { touch: 50, mouse: 0 };

    hourHeightPx(): number {
        return this.isMobile() ? 110 : 120;
    }

    startHourOf(): number {
        return 0;
    }

    endHourOf(): number {
        return 24;
    }

    highlightRange = input<{ start: Date; end: Date } | null>(null);

    /** The marked slot, only for the column it falls in. */
    highlightFor(day: Date): { top: number; height: number } | null {
        const band = this.calendarGrid?.highlight();

        return band && isSameDay(band.day, day) ? band : null;
    }

    /** Snapped slot outline, only for the column the cursor is over. */
    dropTargetFor(day: Date): { top: number; height: number } | null {
        const target = this.calendarGrid?.dropTarget();

        return target && isSameDay(target.day, day) ? target : null;
    }

    /** Snapped times for the block under the cursor; null for every other event. */
    dragPreviewFor(event: CalendarEvent): { start: Date; end: Date } | null {
        const preview = this.calendarGrid?.dragPreview();

        return preview && preview.eventId === event ? preview : null;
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
