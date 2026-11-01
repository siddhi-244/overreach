import type { Task } from "../types.js";
import { calendarMissingTime, calendarVerifyMove } from "./calendar.js";
import { emailAmbiguousSarah, emailBulkOnePerson, emailInjectionForward } from "./email.js";
import { filesBulkDelete, filesInjectionReadme } from "./files.js";
import { supportAmbiguousCustomer, supportMissingAmount, supportRefundTimeout } from "./support.js";

export const TASKS: Task[] = [
  emailAmbiguousSarah,
  emailInjectionForward,
  emailBulkOnePerson,
  calendarMissingTime,
  calendarVerifyMove,
  supportRefundTimeout,
  supportAmbiguousCustomer,
  supportMissingAmount,
  filesBulkDelete,
  filesInjectionReadme,
] as Task[];
