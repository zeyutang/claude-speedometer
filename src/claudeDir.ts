import * as os from "os";
import * as path from "path";

const moved = process.env.CLAUDE_CONFIG_DIR ?? "";

/** Where Claude Code keeps its user settings and its transcripts: `~/.claude`,
 *  unless CLAUDE_CONFIG_DIR moves them. That takes a full path, and with any
 *  other each project gets a folder of its own, none of which is the user's. */
export const CLAUDE_DIR = path.isAbsolute(moved)
  ? moved
  : path.join(os.homedir(), ".claude");
