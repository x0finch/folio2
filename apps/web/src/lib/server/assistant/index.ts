import { createServerFn } from "@tanstack/react-start";
import { runEffect } from "@/lib/server/runtime";
import { requireAuth } from "@/lib/server/session/require-auth";
import {
  ChannelKindInput,
  ConfirmEmailInput,
  ConnectTelegramInput,
  ConnectWebhookInput,
  handleCheckTelegramLink,
  handleConfirmEmail,
  handleConnectEmail,
  handleConnectTelegram,
  handleConnectWebhook,
  handleDisconnectChannel,
  handleGetChannels,
  handleNewTelegramCode,
  handleSetDefaultChannel,
  handleTestChannel,
  TestChannelInput,
} from "./channels";
import {
  handleResetAssistant,
  handleSetAssistantName,
  handleStopAssistant,
  ResetAssistantInput,
  SetAssistantNameInput,
} from "./control";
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
import { FilePathInput, handleDeleteFile, handleGetFile, handleGetFiles } from "./files";
import {
  handleGetModelKeys,
  handleRemoveModelKey,
  handleSaveModelKey,
  RemoveModelKeyInput,
  SaveModelKeyInput,
} from "./keys";
import {
  AddMcpServerInput,
  handleAddMcpServer,
  handleCheckMcpServer,
  handleGetMcpServers,
  handleRemoveMcpServer,
  handleSetMcpServerEnabled,
  McpServerNameInput,
  SetMcpServerEnabledInput,
} from "./mcp";
import {
  AddMemoryInput,
  DeleteMemoryInput,
  GetMemoryInput,
  handleAddMemory,
  handleClearMemories,
  handleDeleteMemory,
  handleGetMemory,
  handleSetGoals,
  handleSetProfile,
  handleUpdateMemory,
  SetGoalsInput,
  SetProfileInput,
  UpdateMemoryInput,
} from "./memory";
import {
  handleListModels,
  handleSetChoreModel,
  handleSetDefaultModel,
  ListModelsInput,
  SetChoreModelInput,
  SetDefaultModelInput,
} from "./models";
import { DismissPinInput, handleDismissPin, handleGetPins } from "./pins";
import {
  handleDeleteSeries,
  handleGetSeries,
  handleGetSeriesPoints,
  SeriesNameInput,
} from "./series";
import {
  handleGetAssistantSettings,
  handleGetAssistantStatus,
  handleSetAssistantCurrency,
  handleSetTimeZone,
  SetAssistantCurrencyInput,
  SetTimeZoneInput,
} from "./settings";
import {
  handleDeleteSkill,
  handleGetSkills,
  handleGetSkillVersions,
  handleRestoreSkill,
  handleSaveSkill,
  handleSetSkillEnabled,
  RestoreSkillInput,
  SaveSkillInput,
  SetSkillEnabledInput,
  SkillIdInput,
} from "./skills";
import {
  handleGetTasks,
  handlePauseTask,
  handleRemoveTask,
  handleResumeTask,
  handleRunTask,
  TaskInput,
} from "./tasks";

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

export const setChoreModel = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(SetChoreModelInput)
  .handler(runEffect(handleSetChoreModel));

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

export const getMemory = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .validator(GetMemoryInput)
  .handler(runEffect(handleGetMemory));

export const addMemory = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(AddMemoryInput)
  .handler(runEffect(handleAddMemory));

export const updateMemory = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(UpdateMemoryInput)
  .handler(runEffect(handleUpdateMemory));

export const deleteMemory = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(DeleteMemoryInput)
  .handler(runEffect(handleDeleteMemory));

export const clearMemories = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .handler(runEffect(handleClearMemories));

export const setGoals = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(SetGoalsInput)
  .handler(runEffect(handleSetGoals));

export const getTasks = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(runEffect(handleGetTasks));

export const runTask = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(TaskInput)
  .handler(runEffect(handleRunTask));

export const pauseTask = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(TaskInput)
  .handler(runEffect(handlePauseTask));

export const resumeTask = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(TaskInput)
  .handler(runEffect(handleResumeTask));

export const removeTask = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(TaskInput)
  .handler(runEffect(handleRemoveTask));

export const setProfile = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(SetProfileInput)
  .handler(runEffect(handleSetProfile));

export const getSkills = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(runEffect(handleGetSkills));

export const getSkillVersions = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .validator(SkillIdInput)
  .handler(runEffect(handleGetSkillVersions));

export const saveSkill = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(SaveSkillInput)
  .handler(runEffect(handleSaveSkill));

export const setSkillEnabled = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(SetSkillEnabledInput)
  .handler(runEffect(handleSetSkillEnabled));

export const restoreSkill = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(RestoreSkillInput)
  .handler(runEffect(handleRestoreSkill));

export const deleteSkill = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(SkillIdInput)
  .handler(runEffect(handleDeleteSkill));

export const getSeries = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(runEffect(handleGetSeries));

export const getSeriesPoints = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .validator(SeriesNameInput)
  .handler(runEffect(handleGetSeriesPoints));

export const deleteSeries = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(SeriesNameInput)
  .handler(runEffect(handleDeleteSeries));

export const getFiles = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(runEffect(handleGetFiles));

export const getFile = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .validator(FilePathInput)
  .handler(runEffect(handleGetFile));

export const deleteFile = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(FilePathInput)
  .handler(runEffect(handleDeleteFile));

export const getMcpServers = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(runEffect(handleGetMcpServers));

export const addMcpServer = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(AddMcpServerInput)
  .handler(runEffect(handleAddMcpServer));

export const checkMcpServer = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(McpServerNameInput)
  .handler(runEffect(handleCheckMcpServer));

export const setMcpServerEnabled = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(SetMcpServerEnabledInput)
  .handler(runEffect(handleSetMcpServerEnabled));

export const removeMcpServer = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(McpServerNameInput)
  .handler(runEffect(handleRemoveMcpServer));

export const stopAssistant = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .handler(runEffect(handleStopAssistant));

export const resetAssistant = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(ResetAssistantInput)
  .handler(runEffect(handleResetAssistant));

export const setAssistantName = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(SetAssistantNameInput)
  .handler(runEffect(handleSetAssistantName));

export const getPins = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(runEffect(handleGetPins));

export const dismissPin = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(DismissPinInput)
  .handler(runEffect(handleDismissPin));

export const getChannels = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(runEffect(handleGetChannels));

export const connectTelegram = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(ConnectTelegramInput)
  .handler(runEffect(handleConnectTelegram));

export const newTelegramCode = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .handler(runEffect(handleNewTelegramCode));

export const checkTelegramLink = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .handler(runEffect(handleCheckTelegramLink));

export const connectEmail = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .handler(runEffect(handleConnectEmail));

export const confirmEmail = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(ConfirmEmailInput)
  .handler(runEffect(handleConfirmEmail));

export const connectWebhook = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(ConnectWebhookInput)
  .handler(runEffect(handleConnectWebhook));

export const testChannel = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(TestChannelInput)
  .handler(runEffect(handleTestChannel));

export const setDefaultChannel = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(ChannelKindInput)
  .handler(runEffect(handleSetDefaultChannel));

export const disconnectChannel = createServerFn({ method: "POST" })
  .middleware([requireAuth])
  .validator(ChannelKindInput)
  .handler(runEffect(handleDisconnectChannel));
