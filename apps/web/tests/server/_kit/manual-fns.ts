import type { AccountSafe, SnapshotWithBalances } from "@folio/db";
import { createAccountFor as createAccountForE } from "@/lib/server/accounts/create";
import * as M from "@/lib/server/manual/store";
import { handleRemoveManualActivity } from "@/lib/server/manual-activities/remove";
import { call } from "./run";

export const createManualAccount = (userId: string, label: string, tokens: string) =>
  call(userId, M.createManualAccount(label, tokens));

export const createAccountFor = (
  userId: string,
  ...args: Parameters<typeof createAccountForE>
): Promise<AccountSafe> => call(userId, createAccountForE(...args));

export const loadManualAccountDetail = (userId: string, accountId: string) =>
  call(userId, M.loadManualAccountDetail(accountId));

export const loadManualAccountSeries = (userId: string, accountId: string, now?: number) =>
  call(userId, M.loadManualAccountSeries(accountId, now));

export const loadManualAccountLiveTotal = (userId: string, accountId: string) =>
  call(userId, M.loadManualAccountLiveTotal(accountId));

export const loadManualHistoryRows = (userId: string, accounts: AccountSafe[], now?: number) =>
  call(userId, M.loadManualHistoryRows(accounts, now));

export const injectManualSnapshots = (
  userId: string,
  accounts: AccountSafe[],
  byAccount: Map<string, SnapshotWithBalances>,
  takenAt?: number,
) => call(userId, M.injectManualSnapshots(accounts, byAccount, takenAt));

export const sealManualAccount = (userId: string, account: AccountSafe, takenAt?: number) =>
  call(userId, M.sealManualAccount(account, takenAt));

export const manualBalancesForWarm = (userId: string, accounts: AccountSafe[]) =>
  call(userId, M.manualBalancesForWarm(accounts));

export const addManualActivities = (
  userId: string,
  ...args: Parameters<typeof M.addManualActivities>
) => call(userId, M.addManualActivities(...args));

export const deleteManualActivity = (userId: string, accountId: string, activityId: string) =>
  call(userId, handleRemoveManualActivity({ accountId, activityId }));

export const editManualActivity = (
  userId: string,
  ...args: Parameters<typeof M.editManualActivity>
) => call(userId, M.editManualActivity(...args));
