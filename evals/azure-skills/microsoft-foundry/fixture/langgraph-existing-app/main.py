from __future__ import annotations

from functools import lru_cache
import json
import os

from azure.ai.projects import AIProjectClient
from azure.identity import DefaultAzureCredential, get_bearer_token_provider
from langchain_core.messages import SystemMessage, ToolMessage
from langchain_core.tools import tool
from langchain_openai import ChatOpenAI
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, MessagesState, StateGraph

SYSTEM_PROMPT = (
    "You are a concise order-support assistant. "
    "For any question about an order, always call lookup_order before answering "
    "and report only the facts returned by the tool. "
    "If an order is not found, ask the customer to double-check the order ID."
)

ORDERS: dict[str, dict[str, str]] = {
    "ORD-1001": {
        "status": "shipped",
        "carrier": "Contoso Express",
        "tracking_number": "CX-9042",
        "estimated_delivery": "2026-08-15",
    },
    "ORD-1002": {
        "status": "processing",
        "carrier": "Contoso Express",
        "estimated_ship_date": "2026-08-12",
    },
}


@tool
def lookup_order(order_id: str) -> str:
    """Look up order shipping and status details by order ID."""
    normalized_id = order_id.strip().upper()
    order = ORDERS.get(normalized_id)
    if not order:
        return json.dumps({"found": False, "order_id": normalized_id})
    return json.dumps({"found": True, "order_id": normalized_id, **order})


TOOLS = [lookup_order]
TOOLS_BY_NAME = {t.name: t for t in TOOLS}


@lru_cache(maxsize=1)
def _get_model():
    credential = DefaultAzureCredential()
    endpoint = os.environ["FOUNDRY_PROJECT_ENDPOINT"]
    with (
        AIProjectClient(endpoint=endpoint, credential=credential) as project,
        project.get_openai_client() as client,
    ):
        base_url = str(client.base_url)

    model = ChatOpenAI(
        model=os.environ["AZURE_AI_MODEL_DEPLOYMENT_NAME"],
        base_url=base_url,
        api_key=get_bearer_token_provider(credential, "https://ai.azure.com/.default"),
        use_responses_api=True,
        output_version="responses/v1",
    )
    return model.bind_tools(TOOLS)


def call_model(state: MessagesState) -> dict:
    messages = [SystemMessage(content=SYSTEM_PROMPT), *state["messages"]]
    reply = _get_model().invoke(messages)
    return {"messages": [reply]}


def should_continue(state: MessagesState) -> str:
    last_message = state["messages"][-1]
    if getattr(last_message, "tool_calls", None):
        return "tools"
    return END


def run_tools(state: MessagesState) -> dict:
    last_message = state["messages"][-1]
    tool_messages = []
    for tool_call in last_message.tool_calls:
        tool_fn = TOOLS_BY_NAME.get(tool_call["name"])
        if tool_fn is None:
            result = json.dumps({"error": f"Unknown tool: {tool_call['name']}"})
        else:
            result = tool_fn.invoke(tool_call["args"])
        tool_messages.append(
            ToolMessage(content=str(result), tool_call_id=tool_call["id"])
        )
    return {"messages": tool_messages}


builder = StateGraph(MessagesState)
builder.add_node("assistant", call_model)
builder.add_node("tools", run_tools)
builder.add_edge(START, "assistant")
builder.add_conditional_edges("assistant", should_continue, {"tools": "tools", END: END})
builder.add_edge("tools", "assistant")
graph = builder.compile(checkpointer=InMemorySaver())
