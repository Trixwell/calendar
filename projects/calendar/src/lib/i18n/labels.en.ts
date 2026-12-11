import {CalendarLabels} from './calendar-labels';

const pluralRules = new Intl.PluralRules('en');

export const LABELS_EN: CalendarLabels = {
    'header.title': 'Calendar',

    'view.year': 'Year',
    'view.month': 'Month',
    'view.week': 'Week',
    'view.day': 'Day',
    'view.today': 'Today',

    'setupDays.action': 'Set up days',
    'setupDays.hint': 'Select days to set up',
    'setupDays.cancel': 'Cancel',
    'setupDays.next': 'Next',
    'selectedDays': (n) => `${n} ${pluralRules.select(n) === 'one' ? 'day' : 'days'} selected`,

    'grid.time': 'Time',
    'daySlider.label': 'Days, swipe left or right',

    'month.freeSlots': 'Free slots',
    'month.more': (n) => `${n} more`,

    'records.total': 'Records:',

    'taskStatus.planned': 'Scheduled',
    'taskStatus.deleted': 'Deleted',
    'taskStatus.cancelled': 'Cancelled',
    'taskStatus.completed': 'Completed',

    'paymentStatus.paid': 'Paid',
    'paymentStatus.notPaid': 'Not paid',
    'paymentStatus.refund': 'Refunded',
    'paymentStatus.inProgress': 'In progress',

    'task.dayOff': 'Day off',
    'task.vacation': 'Vacation',
    'task.sick': 'Sick leave',
    'task.partial': 'Partial day',
    'task.blockedTime': 'Blocked time',
    'task.blockedBySchedule': 'Blocked by schedule',

    'rangeSelection.hint': 'Drag to select a time range',
    'rangeSelection.select': 'Select',

    'datePicker.title': 'Go to date',
    'datePicker.setupDays': 'Set up days',

    'roster.corner': 'Employee',
    'roster.total': 'Total',

    rosterEditor: {
        title: 'Edit entry',
        dayType: 'Day type',
        hours: 'Hours',
        comment: 'Comment',
        save: 'Save',
        delete: 'Delete',
        dayTypePlaceholder: 'Select',
        hoursPlaceholder: '00',
        commentPlaceholder: 'Enter a comment',
    },
};
