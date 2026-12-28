import { handleLlm } from "../../../../llm/proxy";
import { llmProxyDeps } from "../../../../services";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const handle = (request: Request) => process.env.FACTORY_PLATFORM === "azure" ? new Response(null, { status: 404 }) : handleLlm(request, llmProxyDeps());

export { handle as GET, handle as HEAD, handle as POST };
