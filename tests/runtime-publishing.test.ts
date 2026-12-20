import { describe,expect,it,vi } from "vitest";
import { TwitterPublisher } from "../src/twitter/publisher.js";
import type { OAuthTokenManager } from "../src/twitter/oauth.js";
import { QueueWorker } from "../src/queue/queue.worker.js";
import { MemoryRepository } from "../src/database/memory.repository.js";

describe("runtime publishing pause and resume",()=>{
  it("stops live publication when runtime controls pause publishing",async()=>{
    const publisher=new TwitterPublisher(null,{clientId:"",clientSecret:"",dryRun:false,botEnabled:true},vi.fn() as unknown as typeof fetch);
    expect(publisher.canPublish).toBe(true);
    publisher.updateConfig({botEnabled:false});
    expect(publisher.canPublish).toBe(false);
    await expect(publisher.publish("test")).resolves.toMatchObject({ok:false,paused:true});
  });

  it("requires both live and not-dry-run for publication",()=>{
    const publisher=new TwitterPublisher(null,{clientId:"",clientSecret:"",dryRun:true,botEnabled:true},vi.fn() as unknown as typeof fetch);
    publisher.updateConfig({dryRun:false});
    expect(publisher.canPublish).toBe(true);
    publisher.updateConfig({dryRun:true});
    expect(publisher.canPublish).toBe(false);
  });

  it("preserves a claimed item if publishing is paused while obtaining a token, then publishes after resume", async () => {
    let release!: () => void;
    let tokenRequested!: () => void;
    const requested = new Promise<void>(resolve => { tokenRequested = resolve; });
    const tokenReady = new Promise<void>(resolve => { release = resolve; });
    const tokens = {
      getAccessToken: async () => { tokenRequested(); await tokenReady; return "test-token"; }
    } as OAuthTokenManager;
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ data: { id: "tweet-1" } }), {
      status: 200, headers: { "content-type": "application/json" }
    }));
    const publisher = new TwitterPublisher(tokens, { clientId:"test",clientSecret:"",dryRun:false,botEnabled:true }, fetcher);
    const repository = new MemoryRepository();
    await repository.enqueueEvent({ id:"event-1",type:"MATCH_WIN",priority:3,data:{clubName:"Fr3sh FC"} }, "Fr3sh FC won.");
    const worker = new QueueWorker(repository, publisher, { maxPerDay:5,minSeconds:0 });

    const processing = worker.processOne();
    await requested;
    publisher.updateConfig({botEnabled:false});
    release();
    expect(await processing).toMatchObject({status:"retrying",attempts:0});
    expect(fetcher).not.toHaveBeenCalled();
    expect(repository.published).toHaveLength(0);
    expect(await worker.processOne()).toBeNull();
    publisher.updateConfig({botEnabled:true});
    expect(await worker.processOne()).toMatchObject({status:"published",xTweetId:"tweet-1"});
    expect(fetcher).toHaveBeenCalledOnce();
  });
});
