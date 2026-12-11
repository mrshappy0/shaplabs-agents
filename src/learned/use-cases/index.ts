/**
 * Every learned schedule. Add a use case: write its definition next to
 * navien-recirc.ts (calendar, rules, HA policy, mode env var) and list it here.
 * The nightly and weekly jobs, `/agents` and the chat tools pick it up.
 */
import type { LearnedScheduleDef } from '../types';
import { navienRecirc } from './navien-recirc';

export const LEARNED_SCHEDULES: LearnedScheduleDef[] = [navienRecirc];
