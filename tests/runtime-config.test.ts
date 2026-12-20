import { describe, expect,it } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { applyRuntimeOverrides } from "../src/config/runtime.js";

describe("runtime configuration safety",()=>{
  it("applies validated supported overrides and preserves startup",()=>{
    const startup=loadEnv({BOT_ENABLED:"true",DRY_RUN:"false",NODE_ENV:"production"});
    const applied=applyRuntimeOverrides(startup,{revision:3,overrides:{
      MAX_TWEETS_PER_DAY:12,
      MATCH_RESULT_DAILY_RESERVE:5,
      POST_SESSION_RECAPS:false,
    }});
    expect(applied.env.MAX_TWEETS_PER_DAY).toBe(12);
    expect(applied.env.MATCH_RESULT_DAILY_RESERVE).toBe(5);
    expect(applied.env.POST_SESSION_RECAPS).toBe(false);
    expect(startup.MAX_TWEETS_PER_DAY).toBe(25);
    expect(applied.rejected).toEqual([]);
  });

  it("does not permit deployment-level BOT_ENABLED or DRY_RUN restrictions to be raised",()=>{
    const startup=loadEnv({BOT_ENABLED:"false",DRY_RUN:"true",NODE_ENV:"production"});
    const applied=applyRuntimeOverrides(startup,{revision:4,overrides:{BOT_ENABLED:true,DRY_RUN:false}});
    expect(applied.env.BOT_ENABLED).toBe(false);
    expect(applied.env.DRY_RUN).toBe(true);
    expect(applied.rejected).toEqual(["BOT_ENABLED","DRY_RUN"]);
  });

  it("rejects invalid numeric and reserve relationships",()=>{
    const startup=loadEnv({});
    const applied=applyRuntimeOverrides(startup,{revision:5,overrides:{
      QUEUE_CHECK_INTERVAL_SECONDS:0,
      MATCH_RESULT_DAILY_RESERVE:30,
      MAX_TWEETS_PER_DAY:25,
    }});
    expect(applied.rejected).toContain("QUEUE_CHECK_INTERVAL_SECONDS");
    expect(applied.rejected).toContain("MATCH_RESULT_DAILY_RESERVE");
  });

  it("rejects unknown keys, fractional limits and sub-second polling",()=>{
    const startup=loadEnv({});
    const applied=applyRuntimeOverrides(startup,{revision:6,overrides:{
      UNKNOWN_SETTING:true,MAX_TWEETS_PER_DAY:1.5,QUEUE_CHECK_INTERVAL_SECONDS:0.1,
    }});
    expect(applied.rejected).toEqual(["UNKNOWN_SETTING","MAX_TWEETS_PER_DAY","QUEUE_CHECK_INTERVAL_SECONDS"]);
    expect(applied.env.QUEUE_CHECK_INTERVAL_SECONDS).toBe(startup.QUEUE_CHECK_INTERVAL_SECONDS);
  });
});
