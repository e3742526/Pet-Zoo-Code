# IPC (Inter-Process Communication)

This package provides IPC functionality for Roo Code, allowing external applications to communicate with the extension through a socket-based interface.

## Available Commands

The IPC interface supports the following task commands:

### StartNewTask

Starts a task with the supplied settings and prompt. An empty settings object is valid.

Supply the following fields in `data`.

- `configuration` contains the RooCode settings for this task.
- `text` contains the initial task message.
- `images` can contain an array of image data URIs.
- `newTab` selects an editor tab when true. The extension first asks VS Code to revert the active file and close all editors.
- `requestId` is optional. Supply it to receive a `taskStartResponse` event with the same ID.

### CancelTask

Cancels the current sidebar task. Send only the command name. This command takes no task ID.

### CloseTask

Asks VS Code to save files and close the extension's window. This command takes no task ID.

### ResumeTask

Supply the task ID as the `data` string. The extension logs resume errors locally.

### Other commands

| Command               | Input and result                                                                                                                                     |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SendMessage`         | Supply `data.text`, `data.images`, or both. With a webview, the sidebar composer handles the message. Headless mode requires an active sidebar task. |
| `DeleteQueuedMessage` | Supply the message ID as the `data` string. The extension removes it from the current sidebar task's queue.                                          |
| `GetCommands`         | The `commandsResponse` event contains the command list for the sidebar workspace.                                                                    |
| `GetModes`            | The `modesResponse` event contains the sidebar provider's modes.                                                                                     |
| `GetModels`           | The current handler returns an empty object in the `modelsResponse` payload.                                                                         |

## Usage Example

Wait for the server to assign a client ID before sending the first command. Wait for a fresh acknowledgment after each reconnect.

```typescript
import { once } from "node:events"
import { IpcClient } from "@roo-code/ipc"
import { IpcMessageType, TaskCommandName } from "@roo-code/types"

const client = new IpcClient("/path/to/socket")
await once(client, IpcMessageType.Ack)

client.sendCommand({
	commandName: TaskCommandName.ResumeTask,
	data: "task-123",
})
```

To start a new sidebar task, send this command after the acknowledgment.

```typescript
client.sendCommand({
	commandName: TaskCommandName.StartNewTask,
	data: { configuration: {}, text: "Hello, world!", newTab: false },
})
```

## Events

Listen for `IpcMessageType.TaskEvent` on the client. Read `eventName` and `payload` from the event. Examples include `taskStarted`, `taskCompleted`, `taskAborted`, and `message`.

## Socket Path

Set `PET_ZOO_CODE_IPC_SOCKET_PATH` in the extension host environment to enable the server. Give the client that same socket path.
