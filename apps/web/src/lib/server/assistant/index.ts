import { createServerFn } from "@tanstack/react-start";
import { runEffect } from "@/lib/server/runtime";
import { requireAuth } from "@/lib/server/session/require-auth";
import {
  AnswerApprovalInput,
  GetConversationInput,
  GetTimelineInput,
  handleAnswerApproval,
  handleGetConversation,
  handleGetTimeline,
  handlePauseAssistant,
  handleResumeAssistant,
  handleSendMessage,
  SendMessageInput,
} from "./conversation";
import {
  handleGetModelKeys,
  handleRemoveModelKey,
  handleSaveModelKey,
  RemoveModelKeyInput,
  SaveModelKeyInput,
} from "./keys";
import {
  handleListModels,
  handleSetDefaultModel,
  ListModelsInput,
  SetDefaultModelInput,
} from "./models";
import {
  handleGetAssistantSettings,
  handleGetAssistantStatus,
  handleSetAssistantCurrency,
  handleSetTimeZone,
  SetAssistantCurrencyInput,
  SetTimeZoneInput,
} from "./settings";

export const getModelKeys = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(runEffect(handleGetModelKeys));

export const saveModelKey = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(SaveModelKeyInput)
  .handler(runEffect(handleSaveModelKey));

export const removeModelKey = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(RemoveModelKeyInput)
  .handler(runEffect(handleRemoveModelKey));

export const listModels = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .validator(ListModelsInput)
  .handler(runEffect(handleListModels));

export const setDefaultModel = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(SetDefaultModelInput)
  .handler(runEffect(handleSetDefaultModel));

export const getAssistantSettings = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(runEffect(handleGetAssistantSettings));

export const setTimeZone = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(SetTimeZoneInput)
  .handler(runEffect(handleSetTimeZone));

export const setAssistantCurrency = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(SetAssistantCurrencyInput)
  .handler(runEffect(handleSetAssistantCurrency));

export const getAssistantStatus = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(runEffect(handleGetAssistantStatus));

export const sendMessage = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(SendMessageInput)
  .handler(runEffect(handleSendMessage));

export const getConversation = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .validator(GetConversationInput)
  .handler(runEffect(handleGetConversation));

export const answerApproval = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(AnswerApprovalInput)
  .handler(runEffect(handleAnswerApproval));

export const pauseAssistant = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .handler(runEffect(handlePauseAssistant));

export const resumeAssistant = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .handler(runEffect(handleResumeAssistant));

export const getTimeline = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .validator(GetTimelineInput)
  .handler(runEffect(handleGetTimeline));
