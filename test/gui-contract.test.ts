import { describe, expect, test } from "bun:test"
import * as contract from "../src/gui/contract.ts"
import type {
  MissionDetailOutput,
  MissionListOutput,
  MissionSummary,
  MissionTimeline,
  MissionsOutput,
  TimelineCoordinator,
  TimelineDecision,
  TimelineNotice,
  TimelineOrder,
  TimelineRun,
  TimelineTotals,
  TimelineUsage,
} from "../src/gui/contract.ts"
import type {
  MissionDetailOutput as BackendMissionDetailOutput,
  MissionListOutput as BackendMissionListOutput,
  MissionSummary as BackendMissionSummary,
  MissionTimeline as BackendMissionTimeline,
  MissionsOutput as BackendMissionsOutput,
  TimelineOrder as BackendTimelineOrder,
  TimelineRun as BackendTimelineRun,
  TimelineTotals as BackendTimelineTotals,
} from "../src/orca/timeline.ts"
import {
  Orca,
  missionDetailOutputSchema,
  missionListOutputSchema,
  missionSummarySchema,
  missionsOutputSchema,
  missionTimelineSchema,
} from "../src/rpc.ts"

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <Value>() => Value extends Right ? 1 : 2
    ? true
    : false

type Assert<Value extends true> = Value
type Properties<Schema> = Schema extends { properties: infer Value } ? Value : never
type Keys<Schema> = keyof Properties<Schema>
type EnumValues<Schema> = Schema extends { enum: readonly (infer Value)[] } ? Value : never

type MissionSchema = typeof missionsOutputSchema["properties"]["missions"]["items"]
type TotalsSchema = MissionSchema["properties"]["totals"]
type UsageSchema = TotalsSchema["properties"]["usage"]
type DecisionSchema = MissionSchema["properties"]["decisions"]["items"]
type NoticeSchema = MissionSchema["properties"]["notices"]["items"]
type FinalSchema = MissionSchema["properties"]["final"]
type OrderSchema = MissionSchema["properties"]["runs"]["items"]["properties"]["orders"]["items"]
type RunSchema = MissionSchema["properties"]["runs"]["items"]
type WorktreeSchema = MissionSchema["properties"]["worktree"]
type CoordinatorSchema = MissionSchema["properties"]["coordinator"]
type TotalSchema = MissionSchema["properties"]["total"]
type ListSchema = typeof missionListOutputSchema
type SummarySchema = typeof missionSummarySchema
type DetailSchema = typeof missionDetailOutputSchema
type SummaryFinalSchema = NonNullable<SummarySchema["properties"]["final"]>

/** The contract is the backend's own exported type, with no GUI shims. */
type _MissionsOutputMatchesBackend = Assert<Equal<MissionsOutput, BackendMissionsOutput>>
type _MissionTimelineMatchesBackend = Assert<Equal<MissionTimeline, BackendMissionTimeline>>
type _MissionSummaryMatchesBackend = Assert<Equal<MissionSummary, BackendMissionSummary>>
type _MissionListOutputMatchesBackend = Assert<Equal<MissionListOutput, BackendMissionListOutput>>
type _MissionDetailOutputMatchesBackend = Assert<
  Equal<MissionDetailOutput, BackendMissionDetailOutput>
>
type _OrderMatchesBackend = Assert<Equal<TimelineOrder, BackendTimelineOrder>>
type _RunMatchesBackend = Assert<Equal<TimelineRun, BackendTimelineRun>>
type _TotalsMatchesBackend = Assert<Equal<TimelineTotals, BackendTimelineTotals>>

/** Every type field has a schema field and every schema field has a type field. */
type _OutputFields = Assert<Equal<Exclude<keyof MissionsOutput, Keys<typeof missionsOutputSchema>>, never>>
type _OutputSchemaFields = Assert<Equal<Exclude<Keys<typeof missionsOutputSchema>, keyof MissionsOutput>, never>>
type _MissionFields = Assert<Equal<Exclude<keyof MissionTimeline, Keys<MissionSchema>>, never>>
type _MissionSchemaFields = Assert<Equal<Exclude<Keys<MissionSchema>, keyof MissionTimeline>, never>>
type _OrderFields = Assert<Equal<Exclude<keyof TimelineOrder, Keys<OrderSchema>>, never>>
type _OrderSchemaFields = Assert<Equal<Exclude<Keys<OrderSchema>, keyof TimelineOrder>, never>>
type _RunFields = Assert<Equal<Exclude<keyof TimelineRun, Keys<RunSchema>>, never>>
type _RunSchemaFields = Assert<Equal<Exclude<Keys<RunSchema>, keyof TimelineRun>, never>>
type _TotalsFields = Assert<Equal<Exclude<keyof TimelineTotals, Keys<TotalsSchema>>, never>>
type _TotalsSchemaFields = Assert<Equal<Exclude<Keys<TotalsSchema>, keyof TimelineTotals>, never>>
type _UsageFields = Assert<Equal<Exclude<keyof TimelineUsage, Keys<UsageSchema>>, never>>
type _UsageSchemaFields = Assert<Equal<Exclude<Keys<UsageSchema>, keyof TimelineUsage>, never>>
type _DecisionFields = Assert<Equal<Exclude<keyof TimelineDecision, Keys<DecisionSchema>>, never>>
type _DecisionSchemaFields = Assert<Equal<Exclude<Keys<DecisionSchema>, keyof TimelineDecision>, never>>
type _NoticeFields = Assert<Equal<Exclude<keyof TimelineNotice, Keys<NoticeSchema>>, never>>
type _NoticeSchemaFields = Assert<Equal<Exclude<Keys<NoticeSchema>, keyof TimelineNotice>, never>>
type _WorktreeFields = Assert<
  Equal<Exclude<keyof NonNullable<MissionTimeline["worktree"]>, Keys<WorktreeSchema>>, never>
>
type _WorktreeSchemaFields = Assert<
  Equal<Exclude<Keys<WorktreeSchema>, keyof NonNullable<MissionTimeline["worktree"]>>, never>
>
type _CoordinatorFields = Assert<
  Equal<Exclude<keyof NonNullable<MissionTimeline["coordinator"]>, Keys<CoordinatorSchema>>, never>
>
type _CoordinatorSchemaFields = Assert<
  Equal<Exclude<Keys<CoordinatorSchema>, keyof NonNullable<MissionTimeline["coordinator"]>>, never>
>
type _TotalFields = Assert<
  Equal<Exclude<keyof NonNullable<MissionTimeline["total"]>, Keys<TotalSchema>>, never>
>
type _TotalSchemaFields = Assert<
  Equal<Exclude<Keys<TotalSchema>, keyof NonNullable<MissionTimeline["total"]>>, never>
>
type _SummaryFields = Assert<Equal<Exclude<keyof MissionSummary, Keys<SummarySchema>>, never>>
type _SummarySchemaFields = Assert<Equal<Exclude<Keys<SummarySchema>, keyof MissionSummary>, never>>
type _ListFields = Assert<Equal<Exclude<keyof MissionListOutput, Keys<ListSchema>>, never>>
type _ListSchemaFields = Assert<Equal<Exclude<Keys<ListSchema>, keyof MissionListOutput>, never>>
type _DetailFields = Assert<Equal<Exclude<keyof MissionDetailOutput, Keys<DetailSchema>>, never>>
type _DetailSchemaFields = Assert<Equal<Exclude<Keys<DetailSchema>, keyof MissionDetailOutput>, never>>
type _RevisionIsString = Assert<Equal<NonNullable<MissionTimeline["revision"]>, string>>
type _SummaryRevisionIsString = Assert<Equal<MissionSummary["revision"], string>>

/** Enum values stay in lockstep with the published schema. */
type _MissionState = Assert<Equal<MissionTimeline["state"], EnumValues<MissionSchema["properties"]["state"]>>>
type _Isolation = Assert<
  Equal<NonNullable<MissionTimeline["isolation"]>, EnumValues<MissionSchema["properties"]["isolation"]>>
>
type _OrderStage = Assert<Equal<TimelineOrder["stage"], EnumValues<OrderSchema["properties"]["stage"]>>>
type _OrderVerdict = Assert<
  Equal<NonNullable<TimelineOrder["verdict"]>, EnumValues<OrderSchema["properties"]["verdict"]>>
>
type _RunVerdict = Assert<
  Equal<NonNullable<TimelineRun["verdict"]>, EnumValues<RunSchema["properties"]["verdict"]>>
>
type _DecisionStatus = Assert<
  Equal<TimelineDecision["status"], EnumValues<DecisionSchema["properties"]["status"]>>
>
type _NoticeKind = Assert<Equal<TimelineNotice["kind"], EnumValues<NoticeSchema["properties"]["kind"]>>>
type _FinalOutcome = Assert<
  Equal<NonNullable<MissionTimeline["final"]>["outcome"], EnumValues<FinalSchema["properties"]["outcome"]>>
>
type _CostSource = Assert<
  Equal<NonNullable<TimelineOrder["costSource"]>, EnumValues<OrderSchema["properties"]["costSource"]>>
>
type _OrderCostBasis = Assert<
  Equal<
    NonNullable<TimelineOrder["costBasis"]>,
    EnumValues<OrderSchema["properties"]["costBasis"]>
  >
>
type _ReportOnlyLiteral = Assert<
  Equal<NonNullable<TimelineOrder["reportOnly"]>, EnumValues<OrderSchema["properties"]["reportOnly"]>>
>
type _FanoutLiteral = Assert<
  Equal<NonNullable<TimelineRun["fanout"]>, EnumValues<RunSchema["properties"]["fanout"]>>
>
type _CoordinatorCostSource = Assert<
  Equal<
    NonNullable<TimelineCoordinator["costSource"]>,
    EnumValues<CoordinatorSchema["properties"]["costSource"]>
  >
>
type _CoordinatorCostBasis = Assert<
  Equal<
    NonNullable<TimelineCoordinator["costBasis"]>,
    EnumValues<CoordinatorSchema["properties"]["costBasis"]>
  >
>
type _SummaryState = Assert<
  Equal<MissionSummary["state"], EnumValues<SummarySchema["properties"]["state"]>>
>
type _SummaryIsolation = Assert<
  Equal<NonNullable<MissionSummary["isolation"]>, EnumValues<SummarySchema["properties"]["isolation"]>>
>
type _SummaryFinalOutcome = Assert<
  Equal<
    NonNullable<MissionSummary["final"]>["outcome"],
    EnumValues<SummaryFinalSchema["properties"]["outcome"]>
  >
>
type _SummaryTotalMatchesTimeline = Assert<
  Equal<NonNullable<MissionSummary["total"]>, NonNullable<MissionTimeline["total"]>>
>

/** The RPC still exposes the method and both change events the panel follows. */
type _MissionsMethod = Assert<Equal<Extract<"missions", keyof typeof Orca["methods"]>, "missions">>
type _MissionListMethod = Assert<
  Equal<Extract<"missionList", keyof typeof Orca["methods"]>, "missionList">
>
type _MissionDetailMethod = Assert<
  Equal<Extract<"missionDetail", keyof typeof Orca["methods"]>, "missionDetail">
>
type _MissionEvents = Assert<
  Equal<
    Extract<"missionChanged" | "changed", keyof typeof Orca["events"]>,
    "missionChanged" | "changed"
  >
>

describe("GUI mission contract", () => {
  test("is a type-only re-export, so the window imports no backend module", () => {
    expect(Object.keys(contract)).toEqual([])
  })

  test("exposes the missions method and change events the panel subscribes to", () => {
    expect(Orca.id).toBe("orca")
    expect(Orca.methods.missions.output).toBe(missionsOutputSchema)
    expect(Object.keys(Orca.events).sort()).toEqual(["changed", "missionChanged"])
    expect(Orca.events.missionChanged.schema.required).toEqual(["mainSessionID", "missionID"])
    expect(Orca.events.changed.schema.required).toEqual([
      "rootSessionID",
      "runID",
      "revision",
    ])
  })

  test("literal-only flags publish their one allowed value", () => {
    const runs = missionsOutputSchema.properties.missions.items.properties.runs.items
    expect(runs.properties.orders.items.properties.reportOnly.enum).toEqual([true])
    expect(runs.properties.fanout.enum).toEqual([true])
  })

  test("the missions input only names the main session", () => {
    expect(Orca.methods.missions.input).toEqual({
      type: "object",
      properties: { mainSessionID: { type: "string" } },
      required: ["mainSessionID"],
      additionalProperties: false,
    })
  })

  test("exposes the additive missionList and missionDetail methods", () => {
    expect(Orca.methods.missionList.output).toBe(missionListOutputSchema)
    expect(Orca.methods.missionList.input).toEqual({
      type: "object",
      properties: { mainSessionID: { type: "string" } },
      required: ["mainSessionID"],
      additionalProperties: false,
    })
    expect(Orca.methods.missionDetail.output).toBe(missionDetailOutputSchema)
    expect(Orca.methods.missionDetail.input).toEqual({
      type: "object",
      properties: {
        mainSessionID: { type: "string" },
        missionID: { type: "string" },
      },
      required: ["mainSessionID", "missionID"],
      additionalProperties: false,
    })
    expect(missionDetailOutputSchema.properties.mission).toBe(missionTimelineSchema)
  })

  test("the list summary schema requires the summary fields and forbids extras", () => {
    expect(missionSummarySchema.required).toEqual([
      "id",
      "goal",
      "state",
      "createdAt",
      "updatedAt",
      "revision",
    ])
    expect(missionListOutputSchema.required).toEqual(["missions"])
    expect(missionListOutputSchema.additionalProperties).toBe(false)
    expect(missionDetailOutputSchema.additionalProperties).toBe(false)
    expect("required" in missionDetailOutputSchema).toBe(false)
    expect(missionSummarySchema.properties.total).toBe(
      missionsOutputSchema.properties.missions.items.properties.total,
    )
    expect(missionSummarySchema.properties.workerCount).toEqual({
      type: "number",
      description:
        "Worker orders recorded across the mission, from a bounded detail cache. Omitted when no detail read has completed or an order list was truncated.",
    })
    expect(missionSummarySchema.properties.reviewed).toEqual({
      type: "boolean",
      description: "A detail read saw a reviewed run verdict. Omitted when unknown.",
    })
  })
})
