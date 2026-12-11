import {ChangeDetectionStrategy, Component, computed, inject, input} from '@angular/core';
import {DatePipe} from "@angular/common";
import {CalendarView} from "../../entity";
import {CalendarEvent} from "../../../../contracts/calendar-event";
import {CalendarLocale} from "../../../../i18n/calendar-locale";

@Component({
  selector: 'app-calendar-event',
    imports: [
        DatePipe,
    ],
  templateUrl: './calendar-event.component.html',
  styleUrl: './calendar-event.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CalendarEventComponent {
    event = input.required<CalendarEvent>();
    top = input.required<string>();
    height = input.required<string>();
    view = input<CalendarView>(CalendarView.DAY);
    color = input<string>('\'#5444dc\'');
    showDetailsModal = input<boolean>(true);
    /** Column within a cluster of overlapping bookings, so simultaneous visits sit side by side. */
    /** Set while this block is being dragged, so it reads the time it would land on. */
    previewStart = input<Date | null>(null);
    previewEnd = input<Date | null>(null);
    protected readonly clientName = computed(() => this.event().getClientName?.() ?? null);
    protected readonly shownStart = computed(() => this.previewStart() ?? this.event().getStart());
    protected readonly shownEnd = computed(() => this.previewEnd() ?? this.event().getEnd());

    lane = input<number>(0);
    lanes = input<number>(1);

    /** Null when there is nothing to share the column with, leaving the stylesheet's left/right. */
    protected readonly laneStyle = computed(() => {
        const lanes = this.lanes();
        if (lanes <= 1) {
            return null;
        }

        return {
            left: `calc(9px + (100% - 13px) * ${this.lane()} / ${lanes})`,
            width: `calc((100% - 13px) / ${lanes})`,
            right: 'auto',
        };
    });

    protected readonly locale = inject(CalendarLocale);
    private readonly labels = this.locale.labels;

    lightColor = computed(() => {
        const { r, g, b } = this.hexToRgb(this.color());
        const rr = Math.round(r + (255 - r) * 0.7);
        const gg = Math.round(g + (255 - g) * 0.7);
        const bb = Math.round(b + (255 - b) * 0.7);
        return `rgb(${rr}, ${gg}, ${bb})`;
    });

    private hexToRgb(hex: string) {
        const h = hex.replace('#', '');
        const num = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16);
        return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
    }

    isPast(){
        return this.event().getEnd() < new Date();
    }

    isTimeOff(){
        return this.event().isBlocking();
    }

    title(){
        return this.event().getTitle(this.labels);
    }

    protected readonly CalendarView = CalendarView;
}
