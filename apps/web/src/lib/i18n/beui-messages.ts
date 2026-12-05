import type { LocaleMessages } from "@folio/ui/lib/i18n";
import type { messages } from "./messages";

// beUI's own strings (mostly what a screen reader hears from a chart), by its component namespace.
// English is beUI's built-in default, so only other locales are listed.
export const BEUI_MESSAGES: Record<keyof typeof messages, LocaleMessages> = {
  en: {},
  zh: {
    xyChart: {
      noData: "暂无数据",
      missing: "无数据",
      dataCaption: "{label}数据",
      category: "类别",
      total: "合计",
      series: "系列",
      seriesValue: "{name} {value}",
      totalValue: "合计 {value}",
    },
    lineChart: {
      label: "折线图",
      loading: "正在加载数据",
      loadingStatus: "加载中",
      inspect: "{label}:查看数值",
    },
    sparkline: {
      inspect: "{label}:查看各点",
      sample: "第 {index} 个点",
      sampleValue: "{name}:{value}",
      range: "从 {first} 到 {last}",
      up: "上涨 {percent}%",
      down: "下跌 {percent}%",
    },
    donutChart: {
      label: "环形图",
      total: "合计",
    },
    message: {
      user: "我的消息",
      assistant: "助理的消息",
      typing: "正在回复",
    },
    messageScroller: {
      label: "对话",
      jumpToLatest: "回到最新",
    },
    citations: {
      title: "来源",
      viewCitation: "查看来源 {index}",
    },
    CopyButton: {
      copy: "复制",
      copied: "已复制",
    },
    promptInput: {
      placeholder: "给助理发消息",
      label: "消息",
      send: "发送",
      stop: "停止",
      chooseModel: "选择模型",
    },
    combobox: {
      valuePlaceholder: "请选择",
      inputLabel: "搜索",
      inputPlaceholder: "搜索…",
      listLabel: "选项",
      empty: "没有找到。",
    },
    loadingStates: {
      thinking: "思考中…",
    },
    agentActivity: {
      thinking: "思考中…",
      searching: "正在搜索网页…",
      runningTools: "正在使用工具…",
      workingTrace: "处理中…",
      workingMixed: "处理中…",
      thoughtFor: "思考了 {duration}",
      seconds: "{seconds} 秒",
      minutes: "{minutes} 分",
      minutesSeconds: "{minutes} 分 {seconds} 秒",
      searched: "搜索了网页",
      ranToolsOne: "用了 {count} 个工具",
      ranToolsOther: "用了 {count} 个工具",
      traceSummary: "{toolCalls},{messages}",
      toolCallsOne: "{count} 次工具调用",
      toolCallsOther: "{count} 次工具调用",
      messagesOne: "{count} 条消息",
      messagesOther: "{count} 条消息",
      completedStepsOne: "完成了 {count} 步",
      completedStepsOther: "完成了 {count} 步",
      moreResults: "还有 {count} 条",
      read: "读取",
      edit: "编辑",
      write: "写入",
      run: "运行",
    },
  },
};
