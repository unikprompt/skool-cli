import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { BrowserManager } from "./browser-manager.js";
import { PageOps } from "./page-ops.js";
import { SkoolApi, skoolDescToHtml } from "./skool-api.js";
import { markdownToHtml, structuredContentToHtml } from "./html-generator.js";
import type { ApiResult } from "./api-fetch.js";
import type { PageFetch, SessionInfo } from "./page-fetch.js";
import { checkGroupAccess, type GroupAccess, type GroupAccessCode } from "./group-access.js";
import type {
  CreateCourseOptions,
  CreateLessonOptions,
  EditLessonOptions,
  CreateFolderOptions,
  CreatePostOptions,
  EditProfileOptions,
  OperationResult,
  SkoolPost,
  SkoolMember,
  PendingMember,
  SkoolNotification,
  UserProfile,
  UserCommunity,
  ChatChannel,
  ChatMessage,
} from "./types.js";
import type { LoginFailure } from "./login-flow.js";

/**
 * Flat lesson entry produced by walking Skool's __NEXT_DATA__ course tree.
 */
interface LessonTreeLeaf {
  id: string;
  title: string;
  path: string[];
  metadata: Record<string, unknown>;
  self: Record<string, unknown>;
}

/** Walk a Skool __NEXT_DATA__ course node recursively, collecting leaf lessons. */
function walkCourseTree(
  node: unknown,
  path: string[],
  out: LessonTreeLeaf[],
  folders: Array<{ title: string; path: string[]; children: LessonTreeLeaf[] }>
): void {
  if (!node || typeof node !== "object") return;
  const n = node as Record<string, unknown>;
  const self = (n.course as Record<string, unknown>) || n;
  const metadata = (self.metadata as Record<string, unknown>) || {};
  const title = (metadata.title as string) || "";
  const children = n.children as unknown[] | undefined;

  if (children && Array.isArray(children) && children.length > 0) {
    // Folder / branch
    const here = title ? [...path, title] : path;
    // Root of course: do not push as a folder, only descend
    const isRoot = path.length === 0;
    if (!isRoot) {
      const folder = { title, path: here, children: [] as LessonTreeLeaf[] };
      folders.push(folder);
      const before = out.length;
      for (const ch of children) walkCourseTree(ch, here, out, folders);
      folder.children.push(...out.slice(before));
    } else {
      for (const ch of children) walkCourseTree(ch, here, out, folders);
    }
    return;
  }

  // Leaf — lesson
  if (self.id) {
    out.push({
      id: self.id as string,
      title,
      path,
      metadata,
      self,
    });
  }
}

/** Find a node by pageId within a course tree. Returns null when absent. */
function findNodeInTree(
  node: unknown,
  pageId: string,
  path: string[] = []
): { self: Record<string, unknown>; path: string[] } | null {
  if (!node || typeof node !== "object") return null;
  const n = node as Record<string, unknown>;
  const self = (n.course as Record<string, unknown>) || n;
  const metadata = (self.metadata as Record<string, unknown>) || {};
  const title = (metadata.title as string) || "";
  if (self.id === pageId) {
    return { self, path };
  }
  const children = n.children as unknown[] | undefined;
  if (children && Array.isArray(children)) {
    const here = title ? [...path, title] : path;
    for (const ch of children) {
      const result = findNodeInTree(ch, pageId, here);
      if (result) return result;
    }
  }
  return null;
}

/** Extract the course short ID from a Skool classroom URL path. */
function extractCourseShortIdFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const parts = u.pathname.split("/").filter(Boolean);
    // Expected: /{group}/classroom/{shortId}
    const idx = parts.indexOf("classroom");
    if (idx >= 0 && idx + 1 < parts.length) return parts[idx + 1];
  } catch {
    // Ignore malformed URL
  }
  return "";
}

/** Parse a full lesson URL into (group, courseShortId, pageId). */
function parseLessonUrl(
  url: string
): { group: string; courseShortId: string; pageId: string } | null {
  try {
    const u = new URL(url, "https://www.skool.com");
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length < 2) return null;
    const group = parts[0];
    const classroomIdx = parts.indexOf("classroom");
    const courseShortId = classroomIdx >= 0 ? parts[classroomIdx + 1] || "" : "";
    const pageId = u.searchParams.get("md") || "";
    if (!group || !pageId) return null;
    return { group, courseShortId, pageId };
  } catch {
    return null;
  }
}

/**
 * High-level Skool client.
 * This is the main API for both CLI commands and programmatic usage.
 */
export class SkoolClient {
  private browser: BrowserManager;
  private ops: PageOps;
  private api: SkoolApi;

  // Cached IDs for API calls
  private cachedGroupId = "";
  private cachedUserId = "";
  private cachedRootId = "";
  private lastGroupSlug = "";

  constructor() {
    this.browser = new BrowserManager();
    this.ops = new PageOps(this.browser);
    this.api = new SkoolApi(this.browser);
  }

  /** Discover group_id, user_id, root_id for API calls */
  private async discoverIds(
    groupSlug: string,
    courseName?: string
  ): Promise<{ groupId: string; userId: string; rootId: string }> {
    // Return cached if available
    if (this.cachedGroupId && this.cachedUserId && this.cachedRootId) {
      return {
        groupId: this.cachedGroupId,
        userId: this.cachedUserId,
        rootId: this.cachedRootId,
      };
    }

    const page = await this.browser.getPage();

    // Navigate to classroom
    await this.ops.gotoClassroom(groupSlug);

    // Enter course
    if (courseName) {
      await page.getByText(courseName, { exact: false }).first().click();
    } else {
      const courseLink = page.locator('a[href*="/classroom/"]').first();
      if ((await courseLink.count()) > 0) await courseLink.click();
    }
    await page.waitForTimeout(3000);

    // Get group_id from telemetry/page
    let groupId = "";
    page.on("request", (req) => {
      const body = req.postData();
      if (body) {
        const gm = body.match(/"group_id"\s*:\s*"([a-f0-9]{32})"/);
        if (gm && !groupId) groupId = gm[1];
      }
    });

    // Get group_id from page assets if not captured
    if (!groupId) {
      groupId = await page.evaluate(() => {
        const str = document.documentElement.innerHTML;
        const m = str.match(/[a-f0-9]{32}/);
        // Look for the specific pattern in og:image URLs
        const ogMatch = str.match(/assets\.skool\.com\/f\/([a-f0-9]{32})/);
        return ogMatch ? ogMatch[1] : (m ? m[0] : "");
      });
    }

    // Get user_id from JWT auth_token cookie
    let userId = "";
    const cookies = await page.context().cookies();
    const authCookie = cookies.find((c) => c.name === "auth_token");
    if (authCookie) {
      try {
        const payload = JSON.parse(
          Buffer.from(authCookie.value.split(".")[1], "base64").toString()
        );
        userId = payload.user_id || payload.sub || payload.id || "";
      } catch { /* ignore */ }
    }

    // Get root_id by intercepting the POST to api2.skool.com when doing "Add page"
    // Then DELETE the unwanted "New page" that gets created
    let rootId = "";
    let tempPageId = "";

    const rootIdPromise = new Promise<{ rootId: string; pageId: string }>((resolve) => {
      const timeout = setTimeout(() => resolve({ rootId: "", pageId: "" }), 15000);
      page.on("response", async (res) => {
        if (res.url().includes("api2.skool.com/courses") && res.request().method() === "POST") {
          try {
            const data = (await res.json()) as Record<string, unknown>;
            if (data.root_id && data.id) {
              clearTimeout(timeout);
              resolve({
                rootId: data.root_id as string,
                pageId: data.id as string,
              });
            }
          } catch { /* ignore */ }
        }
      });
    });

    // Trigger "Add page" to get root_id
    const courseTopArea = page.locator('div[class*="CourseMenuTop"]').first();
    await courseTopArea.hover();
    await page.waitForTimeout(500);
    await page.evaluate(() => {
      const topArea = document.querySelector('div[class*="CourseMenuTop"]');
      if (!topArea) return;
      topArea.querySelectorAll("div, button, span, svg").forEach((el) => {
        const rect = el.getBoundingClientRect();
        const text = el.textContent?.trim() || "";
        if (rect.width > 10 && rect.width < 50 && rect.height > 10 && rect.height < 50 && text.length < 4) {
          el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        }
      });
    });
    await page.waitForTimeout(800);

    try {
      await page.getByText("Add page", { exact: true }).click({ timeout: 5000 });
    } catch {
      await page.getByText("Add page", { exact: true }).click({ force: true, timeout: 5000 });
    }

    const captured = await rootIdPromise;
    rootId = captured.rootId;
    tempPageId = captured.pageId;

    // Delete the temporary "New page" that was created for discovery
    if (tempPageId) {
      await this.api.deletePage(tempPageId);
    }

    // Cache for future calls
    this.cachedGroupId = groupId;
    this.cachedUserId = userId;
    this.cachedRootId = rootId;
    this.lastGroupSlug = groupSlug;

    return { groupId, userId, rootId };
  }

  // ----------------------------------------------------------
  // Auth
  // ----------------------------------------------------------

  /**
   * Login to Skool with email and password. Starts from a browser without
   * the saved session, and replaces the saved session only on success.
   * On failure `message` says what happened and where the page ended, and
   * `code` names the reason.
   */
  async login(email: string, password: string): Promise<OperationResult & { code?: LoginFailure }> {
    const result = await this.ops.login(email, password);
    return result.ok
      ? { success: true, message: "Logged in successfully. Session cached for future use." }
      : { success: false, message: `Login failed. ${result.message}`, code: result.reason };
  }

  /**
   * Check the saved session AND whether its account can see this group.
   * They are different things: a session of another Skool account is
   * active and still sees nothing of the group. No browser: one API call
   * and the group page, with the saved session.
   */
  async checkGroupAccess(groupSlug: string): Promise<GroupAccess> {
    return checkGroupAccess(
      {
        hasSavedSession: () => this.api.getSessionInfo().hasAuthCookie,
        checkSession: () => this.api.checkSessionStatus(),
        fetchPage: (url) => this.api.fetchPageData(url),
      },
      groupSlug
    );
  }

  /** Check that the session is active and that its account can see the group */
  async checkSession(groupSlug: string): Promise<OperationResult & { code: GroupAccessCode }> {
    const access = await this.checkGroupAccess(groupSlug);
    return { success: access.ok, message: access.message, code: access.code };
  }

  // ----------------------------------------------------------
  // Classroom
  // ----------------------------------------------------------

  /** Discover groupId and userId without entering a course */
  private async discoverGroupIds(
    groupSlug: string
  ): Promise<{ groupId: string; userId: string }> {
    if (this.cachedGroupId && this.cachedUserId) {
      return { groupId: this.cachedGroupId, userId: this.cachedUserId };
    }

    const page = await this.browser.getPage();
    await this.ops.gotoClassroom(groupSlug);
    await page.waitForTimeout(2000);

    // Get group_id from page assets
    const groupId = await page.evaluate(() => {
      const ogMatch = document.documentElement.innerHTML.match(
        /assets\.skool\.com\/f\/([a-f0-9]{32})/
      );
      return ogMatch ? ogMatch[1] : "";
    });

    // Get user_id from JWT auth_token cookie
    let userId = "";
    const cookies = await page.context().cookies();
    const authCookie = cookies.find((c) => c.name === "auth_token");
    if (authCookie) {
      try {
        const payload = JSON.parse(
          Buffer.from(authCookie.value.split(".")[1], "base64").toString()
        );
        userId = payload.user_id || payload.sub || payload.id || "";
      } catch { /* ignore */ }
    }

    this.cachedGroupId = groupId;
    this.cachedUserId = userId;
    this.lastGroupSlug = groupSlug;

    return { groupId, userId };
  }

  /**
   * Scan HTML for local image paths and upload them to Skool.
   * Replaces local paths with Skool CDN URLs.
   */
  private async uploadLocalImages(
    html: string,
    groupId: string
  ): Promise<string> {
    const imgRegex = /<img\s+[^>]*src="([^"]+)"[^>]*>/gi;
    let result = html;
    let match;

    while ((match = imgRegex.exec(html)) !== null) {
      const src = match[1];
      // Skip URLs (http/https/data)
      if (src.startsWith("http") || src.startsWith("data:")) continue;

      // Resolve local path
      const localPath = resolve(src);
      if (!existsSync(localPath)) continue;

      const upload = await this.api.uploadFile(localPath, groupId);
      if (upload && upload.readUrl) {
        result = result.replace(src, upload.readUrl);
      }
    }

    return result;
  }

  /** Create a new course in a Skool group */
  async createCourse(options: CreateCourseOptions): Promise<OperationResult> {
    const privacyMap: Record<string, number> = {
      open: 0,
      level: 1,
      buy: 2,
      time: 3,
      private: 4,
    };

    try {
      const { groupId, userId } = await this.discoverGroupIds(options.group);

      if (!groupId || !userId) {
        return { success: false, message: "Could not discover Skool IDs." };
      }

      // Upload cover image if provided
      let coverImage: string | undefined;
      let coverImageFile: string | undefined;
      if (options.coverImage) {
        const upload = await this.api.uploadFile(options.coverImage, groupId);
        if (upload) {
          coverImage = upload.readUrl;
          coverImageFile = upload.fileId;
        }
      }

      const result = await this.api.createCourse({
        groupId,
        userId,
        title: options.title,
        description: options.description,
        privacy: privacyMap[options.privacy || "open"] ?? 0,
        coverImage,
        coverImageFile,
      });

      return { success: result.success, message: result.message };
    } catch (error) {
      return {
        success: false,
        message: `Failed to create course: ${(error as Error).message}`,
      };
    }
  }

  /** List all courses in a group */
  async listCourses(groupSlug: string): Promise<{
    success: boolean;
    message: string;
    courses: { id: string; title: string; description: string; privacy: number }[];
  }> {
    try {
      const page = await this.browser.getPage();
      await page.goto(`https://www.skool.com/${groupSlug}/classroom`);
      await page.waitForTimeout(3000);

      const courses = await page.evaluate(() => {
        const script = document.querySelector("script#__NEXT_DATA__");
        if (!script) return [];
        const data = JSON.parse(script.textContent || "{}");
        const allCourses = data?.props?.pageProps?.allCourses;
        if (!Array.isArray(allCourses)) return [];
        return allCourses.map((c: Record<string, unknown>) => {
          const meta = c.metadata as Record<string, unknown> || {};
          return {
            id: c.id as string,
            title: (meta.title as string) || "",
            description: (meta.desc as string) || "",
            privacy: (meta.privacy as number) || 0,
          };
        });
      });

      return {
        success: true,
        message: `Found ${courses.length} course(s)`,
        courses,
      };
    } catch (error) {
      return {
        success: false,
        message: `Failed to list courses: ${(error as Error).message}`,
        courses: [],
      };
    }
  }

  /** Edit a course's title, description, privacy, or cover image */
  async editCourse(options: {
    id: string;
    title?: string;
    description?: string;
    privacy?: "open" | "level" | "buy" | "time" | "private";
    coverImage?: string;
    group?: string;
  }): Promise<OperationResult> {
    const privacyMap: Record<string, number> = {
      open: 0, level: 1, buy: 2, time: 3, private: 4,
    };

    if (!options.title && !options.description && !options.privacy && !options.coverImage) {
      return { success: false, message: "Nothing to update. Provide --title, --description, --privacy, or --cover." };
    }

    try {
      const body: Record<string, unknown> = {};
      if (options.title) body.title = options.title;
      if (options.description !== undefined) body.desc = options.description;
      if (options.privacy) body.privacy = privacyMap[options.privacy] ?? 0;

      if (options.coverImage) {
        let groupId = this.cachedGroupId;
        if (!groupId && options.group) {
          const ids = await this.discoverGroupIds(options.group);
          groupId = ids.groupId;
        }
        if (groupId) {
          const upload = await this.api.uploadFile(options.coverImage, groupId);
          if (upload) {
            body.cover_image = upload.readUrl;
            body.cover_image_file = upload.fileId;
          }
        }
      }

      const result = await this.api.updateCourse(options.id, body);
      return { success: result.success, message: result.message };
    } catch (error) {
      return { success: false, message: `Failed to edit course: ${(error as Error).message}` };
    }
  }

  /** Move a course left or right */
  async moveCourse(courseId: string, direction: "left" | "right"): Promise<OperationResult> {
    try {
      const result = await this.api.moveCourse(courseId, direction);
      return { success: result.success, message: result.message };
    } catch (error) {
      return { success: false, message: `Failed to move course: ${(error as Error).message}` };
    }
  }

  /** Duplicate a course */
  async duplicateCourse(courseId: string): Promise<OperationResult> {
    try {
      const result = await this.api.duplicateCourse(courseId);
      return { success: result.success, message: result.message };
    } catch (error) {
      return { success: false, message: `Failed to duplicate course: ${(error as Error).message}` };
    }
  }

  /** Delete a course by ID */
  async deleteCourse(courseId: string): Promise<OperationResult> {
    return this.deleteLesson(courseId);
  }

  /** Create a new folder (module) in a Skool classroom course */
  async createFolder(options: CreateFolderOptions): Promise<OperationResult> {
    try {
      const { groupId, userId, rootId } = await this.discoverIds(
        options.group,
        options.course
      );

      if (!groupId || !rootId) {
        return { success: false, message: "Could not discover Skool IDs." };
      }

      const result = await this.api.createFolder({
        groupId,
        parentId: rootId,
        rootId,
        title: options.title,
      });

      return { success: result.success, message: result.message };
    } catch (error) {
      return {
        success: false,
        message: `Failed to create folder: ${(error as Error).message}`,
      };
    }
  }

  /** Find a folder by name and return its ID.
   * Navigates to the course page and extracts folder data from __NEXT_DATA__.
   */
  private async findFolderByName(
    groupId: string,
    rootId: string,
    folderName: string
  ): Promise<string | null> {
    const page = await this.browser.getPage();

    // Navigate directly to the course page to get fresh __NEXT_DATA__
    const courseUrl = `https://www.skool.com/${this.lastGroupSlug || "x"}/classroom/${rootId}`;
    await page.goto(courseUrl);
    await page.waitForTimeout(3000);

    const folderId = await page.evaluate(
      ({ name }) => {
        const script = document.querySelector("script#__NEXT_DATA__");
        if (!script) return "";

        try {
          const data = JSON.parse(script.textContent || "{}");
          const course = data?.props?.pageProps?.course;
          if (!course?.children) return "";

          // Walk the children tree looking for folders (unitType: "set")
          for (const child of course.children) {
            const c = child.course || child;
            const title = c.metadata?.title || c.name || "";
            const unitType = c.unitType || c.unit_type || "";
            if (
              unitType === "set" &&
              title.toLowerCase() === name.toLowerCase()
            ) {
              return c.id;
            }
          }
        } catch {
          // ignore parse errors
        }
        return "";
      },
      { name: folderName }
    );

    return folderId || null;
  }

  /** Create a new lesson in a Skool classroom module */
  async createLesson(options: CreateLessonOptions): Promise<OperationResult> {
    // Resolve HTML content
    let html: string;

    if (options.htmlContent) {
      html = options.htmlContent;
    } else if (options.markdownContent) {
      html = markdownToHtml(options.markdownContent);
    } else if (options.filePath) {
      const content = readFileSync(options.filePath, "utf-8");

      if (options.filePath.endsWith(".json")) {
        const parsed = JSON.parse(content);
        const sc = parsed.skool_class || parsed;
        html = structuredContentToHtml(sc);
      } else if (
        options.filePath.endsWith(".html") ||
        options.filePath.endsWith(".htm")
      ) {
        html = content;
      } else {
        html = markdownToHtml(content);
      }
    } else {
      return {
        success: false,
        message: "No content provided. Use --file, --html, or provide markdown content.",
      };
    }

    try {
      // Discover IDs via browser navigation
      const { groupId, userId, rootId } = await this.discoverIds(
        options.group,
        options.course
      );

      if (!groupId || !userId || !rootId) {
        return {
          success: false,
          message: "Could not discover Skool IDs. Check your auth session.",
        };
      }

      // Resolve parent: if folder specified, find its ID
      let parentId = rootId;
      if (options.folderId) {
        // Direct folder ID provided
        parentId = options.folderId;
      } else if (options.folder) {
        const folderId = await this.findFolderByName(groupId, rootId, options.folder);
        if (!folderId) {
          return {
            success: false,
            message: `Folder "${options.folder}" not found. Try --folder-id with the folder ID directly.`,
          };
        }
        parentId = folderId;
      }

      // Upload local images if any
      html = await this.uploadLocalImages(html, groupId);

      // Create lesson via direct API call
      const result = await this.api.createPage({
        groupId,
        userId,
        parentId,
        rootId,
        title: options.title,
        content: html,
        videoUrl: options.videoUrl,
        resources: options.resources,
      });

      return {
        success: result.success,
        message: result.message,
      };
    } catch (error) {
      return {
        success: false,
        message: `Failed to create lesson: ${(error as Error).message}`,
      };
    }
  }

  /**
   * Get a lesson's full content and metadata.
   *
   * Skool's public REST API does not expose a GET endpoint for individual
   * pages, so we navigate to the lesson URL and extract __NEXT_DATA__ which
   * contains the full TipTap desc for the currently-selected lesson.
   *
   * Provide either `url` (full lesson URL) or (`group` + `pageId`). If only
   * group+pageId is given, we first discover the course short ID by walking
   * the classroom tree, then navigate to the lesson URL.
   */
  async getLesson(options: {
    pageId?: string;
    group?: string;
    courseShortId?: string;
    courseName?: string;
    url?: string;
  }): Promise<{
    success: boolean;
    message: string;
    data?: {
      id: string;
      title: string;
      desc: string;
      html: string;
      videoLink?: string;
      coursePath: string[];
      courseShortId: string;
      group: string;
      url: string;
      metadata: Record<string, unknown>;
    };
  }> {
    try {
      let group = options.group || "";
      let courseShortId = options.courseShortId || "";
      let pageId = options.pageId || "";

      if (options.url) {
        const parsed = parseLessonUrl(options.url);
        if (!parsed) {
          return { success: false, message: `Could not parse lesson URL: ${options.url}` };
        }
        group = parsed.group;
        courseShortId = parsed.courseShortId;
        pageId = parsed.pageId;
      }

      if (!group || !pageId) {
        return {
          success: false,
          message: "Provide --url or (--group and --id).",
        };
      }

      // If we don't yet know the courseShortId, discover it by loading the
      // classroom and walking the tree to find the lesson's containing course.
      if (!courseShortId) {
        const discovered = await this.findLessonCourseShortId(
          group,
          pageId,
          options.courseName
        );
        if (!discovered) {
          return {
            success: false,
            message: `Could not locate lesson ${pageId} in group ${group}. Provide --course-short-id.`,
          };
        }
        courseShortId = discovered;
      }

      const lessonUrl = `https://www.skool.com/${group}/classroom/${courseShortId}?md=${pageId}`;
      const page = await this.browser.getPage();
      await page.goto(lessonUrl, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(2500);

      const treeJson = await page.evaluate(() => {
        const script = document.querySelector("script#__NEXT_DATA__");
        return script ? script.textContent : null;
      });

      if (!treeJson) {
        return {
          success: false,
          message: `Could not read __NEXT_DATA__ from ${lessonUrl}`,
        };
      }

      const parsed = JSON.parse(treeJson) as Record<string, unknown>;
      const pageProps = (parsed.props as Record<string, unknown> | undefined)
        ?.pageProps as Record<string, unknown> | undefined;
      const rootCourseNode = pageProps?.course;
      if (!rootCourseNode) {
        return { success: false, message: "No course tree in __NEXT_DATA__." };
      }

      const match = findNodeInTree(rootCourseNode, pageId);
      if (!match) {
        return {
          success: false,
          message: `Lesson ${pageId} not found in course tree at ${lessonUrl}`,
        };
      }

      const metadata = (match.self.metadata as Record<string, unknown>) || {};
      const title = (metadata.title as string) || "";
      const desc = (metadata.desc as string) || "";
      const html = desc.startsWith("[v2]") ? skoolDescToHtml(desc) : desc;
      const videoLink = (metadata.video_link as string) || undefined;

      return {
        success: true,
        message: `Fetched lesson ${pageId}`,
        data: {
          id: pageId,
          title,
          desc,
          html,
          videoLink,
          coursePath: match.path,
          courseShortId,
          group,
          url: lessonUrl,
          metadata,
        },
      };
    } catch (error) {
      return {
        success: false,
        message: `Failed to get lesson: ${(error as Error).message}`,
      };
    }
  }

  /**
   * Navigate to a group's classroom and extract the full pageProps.course
   * tree from __NEXT_DATA__.
   *
   * Resolves the course's URL slug from pageProps.allCourses on the
   * classroom landing (the `name` field on each course IS the slug), then
   * navigates directly to the course URL so __NEXT_DATA__ contains the
   * full server-rendered course tree.
   *
   * Avoids two failure modes of the previous click-then-read approach:
   * 1. `getByText(courseName).first()` resolved to a <div class="CourseTitle">
   *    that is not always reliably clickable across Skool group themes.
   * 2. Even when the click succeeded, Skool routes client-side via Next.js;
   *    the __NEXT_DATA__ script tag retains the original landing payload
   *    and does not refresh with the new course's tree. The result was a
   *    null or partial `pageProps.course` (only the active module loaded,
   *    not the sibling modules' children) — exactly the bug seen with
   *    operadores-aumentados / "Caja de Herramientas" returning 3 folders
   *    where only the active one had children.
   */
  private async fetchCourseTree(
    groupSlug: string,
    courseName?: string
  ): Promise<{ courseShortId: string; rootNode: unknown } | null> {
    const page = await this.browser.getPage();

    // Step 1: load classroom landing and pull the course list
    await this.ops.gotoClassroom(groupSlug);
    await page.waitForTimeout(1500);

    const allCourses = await page.evaluate(() => {
      const s = document.querySelector("script#__NEXT_DATA__");
      if (!s || !s.textContent) return [];
      try {
        const d = JSON.parse(s.textContent);
        const list = d?.props?.pageProps?.allCourses;
        if (!Array.isArray(list)) return [];
        return list.map((c: Record<string, unknown>) => ({
          shortId: (c.name as string) || "",
          title:
            ((c.metadata as Record<string, unknown> | undefined)?.title as string) ||
            "",
        }));
      } catch {
        return [];
      }
    });

    // Step 2: pick a course (by name match if provided, else first)
    let target = allCourses[0];
    if (courseName && allCourses.length > 0) {
      const needle = courseName.toLowerCase();
      const match = allCourses.find((c) => c.title.toLowerCase().includes(needle));
      if (match) target = match;
    }
    if (!target || !target.shortId) return null;

    // Step 3: navigate directly to the course URL for a fresh SSR payload
    const courseUrl = `https://www.skool.com/${groupSlug}/classroom/${target.shortId}`;
    await page.goto(courseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(2000);

    const treeJson = await page.evaluate(() => {
      const script = document.querySelector("script#__NEXT_DATA__");
      return script ? script.textContent : null;
    });
    if (!treeJson) return null;
    const parsed = JSON.parse(treeJson) as Record<string, unknown>;
    const pageProps = (parsed.props as Record<string, unknown> | undefined)
      ?.pageProps as Record<string, unknown> | undefined;
    const rootNode = pageProps?.course;
    if (!rootNode) return null;
    return { courseShortId: target.shortId, rootNode };
  }

  /**
   * Walk a group's classroom looking for a lesson by pageId. If courseName is
   * provided, searches that course first. Falls back to the default course.
   * Returns the courseShortId that owns the lesson, or null if not found.
   */
  private async findLessonCourseShortId(
    groupSlug: string,
    pageId: string,
    courseName?: string
  ): Promise<string | null> {
    const tree = await this.fetchCourseTree(groupSlug, courseName);
    if (!tree) return null;
    const match = findNodeInTree(tree.rootNode, pageId);
    if (match) return tree.courseShortId;
    return null;
  }

  /** Edit an existing lesson's title and/or content */
  async editLesson(options: EditLessonOptions): Promise<OperationResult> {
    let html: string | undefined;

    if (options.htmlContent) {
      html = options.htmlContent;
    } else if (options.markdownContent) {
      html = markdownToHtml(options.markdownContent);
    } else if (options.filePath) {
      const content = readFileSync(options.filePath, "utf-8");

      if (options.filePath.endsWith(".json")) {
        const parsed = JSON.parse(content);
        const sc = parsed.skool_class || parsed;
        html = structuredContentToHtml(sc);
      } else if (
        options.filePath.endsWith(".html") ||
        options.filePath.endsWith(".htm")
      ) {
        html = content;
      } else {
        html = markdownToHtml(content);
      }
    }

    if (!options.title && !html && !options.videoUrl && !options.resources) {
      return {
        success: false,
        message: "Nothing to update. Provide --title, --file, --html, --markdown, --video, or --resource.",
      };
    }

    try {
      // Upload local images if any
      if (html && this.cachedGroupId) {
        html = await this.uploadLocalImages(html, this.cachedGroupId);
      }

      const result = await this.api.updatePage(options.id, {
        title: options.title,
        content: html,
        videoUrl: options.videoUrl,
        resources: options.resources,
      });
      return { success: result.success, message: result.message };
    } catch (error) {
      return {
        success: false,
        message: `Failed to edit lesson: ${(error as Error).message}`,
      };
    }
  }

  /** Move a lesson to a different folder */
  async moveLesson(options: {
    id: string;
    targetFolderId?: string;
    targetFolder?: string;
    group?: string;
    course?: string;
  }): Promise<OperationResult> {
    let targetId = options.targetFolderId;

    if (!targetId && options.targetFolder && options.group) {
      const { groupId, rootId } = await this.discoverIds(
        options.group,
        options.course
      );
      if (!rootId) {
        return { success: false, message: "Could not discover course IDs." };
      }
      targetId = await this.findFolderByName(groupId, rootId, options.targetFolder) || undefined;
      if (!targetId) {
        return {
          success: false,
          message: `Folder "${options.targetFolder}" not found. Use --target-folder-id with the ID directly.`,
        };
      }
    }

    if (!targetId) {
      return {
        success: false,
        message: "No target specified. Use --target-folder or --target-folder-id.",
      };
    }

    try {
      const result = await this.api.movePage(options.id, targetId);
      return { success: result.success, message: result.message };
    } catch (error) {
      return {
        success: false,
        message: `Failed to move lesson: ${(error as Error).message}`,
      };
    }
  }

  /**
   * List all lessons and folders in a course by walking Skool's
   * __NEXT_DATA__ course tree. Returns a flat hierarchical view with real
   * page IDs and the course's short ID for URL construction.
   */
  async listLessons(
    groupSlug: string,
    courseName?: string
  ): Promise<{
    success: boolean;
    message: string;
    courseShortId?: string;
    items: Array<{
      name: string;
      type: "folder" | "lesson";
      id?: string;
      href?: string;
      path?: string[];
      children?: Array<{
        name: string;
        id?: string;
        href?: string;
        path?: string[];
      }>;
    }>;
  }> {
    try {
      const tree = await this.fetchCourseTree(groupSlug, courseName);
      if (!tree) {
        return {
          success: false,
          message: "Could not read course tree from __NEXT_DATA__",
          items: [],
        };
      }

      const leaves: LessonTreeLeaf[] = [];
      const folders: Array<{
        title: string;
        path: string[];
        children: LessonTreeLeaf[];
      }> = [];
      walkCourseTree(tree.rootNode, [], leaves, folders);

      const items: Array<{
        name: string;
        type: "folder" | "lesson";
        id?: string;
        href?: string;
        path?: string[];
        children?: Array<{
          name: string;
          id?: string;
          href?: string;
          path?: string[];
        }>;
      }> = [];

      for (const folder of folders) {
        const children = folder.children.map((leaf) => ({
          name: leaf.title,
          id: leaf.id,
          href: `/${groupSlug}/classroom/${tree.courseShortId}?md=${leaf.id}`,
          path: leaf.path,
        }));
        items.push({
          name: folder.title,
          type: "folder" as const,
          path: folder.path,
          children,
        });
      }

      return {
        success: true,
        message: `Found ${leaves.length} lesson(s) across ${folders.length} folder(s)`,
        courseShortId: tree.courseShortId,
        items,
      };
    } catch (error) {
      return {
        success: false,
        message: `Failed to list lessons: ${(error as Error).message}`,
        items: [],
      };
    }
  }

  /** Legacy DOM-based sidebar scrape, kept for reference. Unused. */
  private async listLessonsFromDom(
    groupSlug: string,
    courseName?: string
  ): Promise<{
    success: boolean;
    message: string;
    items: Array<{
      name: string;
      type: "folder" | "lesson";
      id?: string;
      href?: string;
      children?: Array<{ name: string; id?: string; href?: string }>;
    }>;
  }> {
    try {
      const page = await this.browser.getPage();

      // Navigate to classroom and enter course
      await this.ops.gotoClassroom(groupSlug);
      if (courseName) {
        await page.getByText(courseName, { exact: false }).first().click();
      } else {
        const link = page.locator('a[href*="/classroom/"]').first();
        if ((await link.count()) > 0) await link.click();
      }
      await page.waitForTimeout(3000);

      // Extract structure from sidebar DOM
      // Folders have class MenuItemTitle with a chevron (expandable)
      // Lessons are links inside expanded folders or at course root
      const items = await page.evaluate(() => {
        // Extract a lesson page ID from a Skool classroom href.
        // Format is /{group}/classroom/{courseId}?md={pageId} — we pull md.
        // Fallback to the last path segment if md is absent.
        const extractId = (href: string | null | undefined): string | undefined => {
          if (!href) return undefined;
          try {
            const u = new URL(href, window.location.origin);
            const md = u.searchParams.get("md");
            if (md) return md;
            const parts = u.pathname.split("/").filter(Boolean);
            const last = parts[parts.length - 1];
            if (last && last !== "classroom") return last;
          } catch {
            // Ignore malformed href
          }
          return undefined;
        };

        const result: Array<{
          name: string;
          type: "folder" | "lesson";
          id?: string;
          href?: string;
          children?: Array<{ name: string; id?: string; href?: string }>;
        }> = [];

        // All items in the sidebar menu
        const wrappers = document.querySelectorAll(
          'div[class*="MenuItemWrapper"]'
        );

        let currentFolder: {
          name: string;
          type: "folder";
          children: Array<{ name: string; id?: string; href?: string }>;
        } | null = null;

        wrappers.forEach((wrapper) => {
          const titleEl = wrapper.querySelector(
            'div[class*="MenuItemTitle"]'
          );
          const name = titleEl?.textContent?.trim() || "";
          if (!name) return;

          // Check if this is a folder (has SetMenuItem children or is a "set" type)
          // Folders have a chevron (expand/collapse) indicator
          const hasChevron =
            wrapper.querySelector('svg, [class*="Chevron"], [class*="arrow"]') !== null;
          const setItems = wrapper.querySelector(
            'div[class*="SetMenuItem"]'
          );

          // A folder is an item that contains other items
          // In the DOM: folders are top-level MenuItemWrapper with child SetMenuItem items
          if (setItems || wrapper.classList.toString().includes("SetMenuItem") === false) {
            // Check if this item has children (is expanded with lessons underneath)
            const childContainer = wrapper.querySelector(
              'div[class*="SetMenuItem"]'
            );
            if (childContainer) {
              // This is a folder with visible children
              currentFolder = { name, type: "folder", children: [] };
              // Children are links inside this wrapper
              const childLinks = wrapper.querySelectorAll(
                'a[href*="/classroom/"]'
              );
              childLinks.forEach((link) => {
                const childName = link.textContent?.trim() || "";
                const href = (link as HTMLAnchorElement).getAttribute("href") || undefined;
                const id = extractId(href);
                if (childName && childName !== name) {
                  currentFolder!.children.push({ name: childName, id, href });
                }
              });
              result.push(currentFolder);
              currentFolder = null;
            } else {
              // Standalone item (could be a collapsed folder or a root-level lesson)
              // Check if it has a link (lessons have links, folders don't always)
              const link = wrapper.querySelector('a[href*="/classroom/"]');
              if (link) {
                const href = (link as HTMLAnchorElement).getAttribute("href") || undefined;
                const id = extractId(href);
                result.push({ name, type: "lesson", id, href });
              } else {
                // Collapsed folder (no children visible)
                result.push({ name, type: "folder", children: [] });
              }
            }
          }
        });

        return result;
      });

      return { success: true, message: `Found ${items.length} items`, items };
    } catch (error) {
      return {
        success: false,
        message: `Failed to list lessons: ${(error as Error).message}`,
        items: [],
      };
    }
  }

  /** Delete a lesson or folder by ID */
  async deleteLesson(pageId: string): Promise<OperationResult> {
    try {
      const success = await this.api.deletePage(pageId);
      return {
        success,
        message: success
          ? `Deleted successfully. ID: ${pageId}`
          : `Delete failed for ID: ${pageId}`,
      };
    } catch (error) {
      return {
        success: false,
        message: `Failed to delete: ${(error as Error).message}`,
      };
    }
  }

  // ----------------------------------------------------------
  // Community
  // ----------------------------------------------------------

  /** Create a community post via API */
  async createPost(options: CreatePostOptions): Promise<OperationResult> {
    try {
      const { groupId } = await this.discoverGroupIds(options.group);
      if (!groupId) {
        return { success: false, message: "Could not discover group ID." };
      }

      // Resolve category name to ID if needed
      let labelId = "";
      if (options.category) {
        const cats = await this.getCategoriesFromApi(options.group);
        const match = cats.find(
          (c) => c.name.toLowerCase() === options.category!.toLowerCase()
        );
        labelId = match ? match.id : options.category;
      }

      if (!labelId) {
        // Get first category as default
        const cats = await this.getCategoriesFromApi(options.group);
        if (cats.length > 0) labelId = cats[0].id;
      }

      const result = await this.api.createPost({
        groupId,
        title: options.title,
        content: options.body,
        labels: labelId,
      });

      return { success: result.success, message: result.message };
    } catch (error) {
      return {
        success: false,
        message: `Failed to create post: ${(error as Error).message}`,
      };
    }
  }

  /** Get categories from __NEXT_DATA__ */
  private async getCategoriesFromApi(
    groupSlug: string
  ): Promise<{ id: string; name: string }[]> {
    const page = await this.browser.getPage();
    await page.goto(`https://www.skool.com/${groupSlug}`);
    await page.waitForTimeout(3000);

    return page.evaluate(() => {
      const script = document.querySelector("script#__NEXT_DATA__");
      if (!script) return [];
      const d = JSON.parse(script.textContent || "{}");
      const labels = d?.props?.pageProps?.currentGroup?.labels || [];
      return labels.map((l: Record<string, unknown>) => ({
        id: l.id as string,
        name: ((l.metadata as Record<string, unknown>)?.displayName as string) || "",
      }));
    });
  }

  /** Get posts from a community */
  /** Edit an existing post */
  async editPost(options: {
    id: string;
    title?: string;
    body?: string;
    category?: string;
  }): Promise<OperationResult> {
    if (!options.title && !options.body && !options.category) {
      return { success: false, message: "Nothing to update. Provide --title, --body, or --category." };
    }
    try {
      // If category name provided, resolve to ID
      let labels: string | undefined;
      if (options.category) {
        // Category ID will need to be resolved - for now pass as-is
        // Users can get category IDs from get-categories --json
        labels = options.category;
      }
      const result = await this.api.updatePost(options.id, {
        title: options.title,
        content: options.body,
        labels,
      });
      return { success: result.success, message: result.message };
    } catch (error) {
      return { success: false, message: `Failed to edit post: ${(error as Error).message}` };
    }
  }

  /** Delete a post by ID */
  async deletePost(postId: string): Promise<OperationResult> {
    try {
      const result = await this.api.deletePost(postId);
      return { success: result.success, message: result.message };
    } catch (error) {
      return { success: false, message: `Failed to delete post: ${(error as Error).message}` };
    }
  }

  /** Create a calendar event */
  async createEvent(options: {
    group: string;
    title: string;
    description?: string;
    startTime: string;
    endTime: string;
    timezone?: string;
    coverImage?: string;
    recurrence?: { frequency: string; interval: number; days: number[] };
  }): Promise<OperationResult> {
    try {
      const { groupId } = await this.discoverGroupIds(options.group);
      if (!groupId) {
        return { success: false, message: "Could not discover group ID." };
      }

      let coverUrl: string | undefined;
      if (options.coverImage) {
        const upload = await this.api.uploadFile(options.coverImage, groupId);
        if (upload) coverUrl = upload.readUrl;
      }

      const result = await this.api.createEvent({
        groupId,
        title: options.title,
        description: options.description,
        startTime: options.startTime,
        endTime: options.endTime,
        timezone: options.timezone,
        coverImage: coverUrl,
        recurrence: options.recurrence,
      });

      return { success: result.success, message: result.message };
    } catch (error) {
      return { success: false, message: `Failed to create event: ${(error as Error).message}` };
    }
  }

  /** Edit a calendar event */
  async editEvent(options: {
    id: string;
    group: string;
    title?: string;
    description?: string;
    startTime?: string;
    endTime?: string;
    timezone?: string;
    coverImage?: string;
    recurrence?: { frequency: string; interval: number; days: number[] };
  }): Promise<OperationResult> {
    try {
      const { groupId } = await this.discoverGroupIds(options.group);
      if (!groupId) {
        return { success: false, message: "Could not discover group ID." };
      }

      let coverUrl: string | undefined;
      if (options.coverImage) {
        const upload = await this.api.uploadFile(options.coverImage, groupId);
        if (upload) coverUrl = upload.readUrl;
      }

      const result = await this.api.editEvent(options.id, {
        groupId,
        title: options.title,
        description: options.description,
        startTime: options.startTime,
        endTime: options.endTime,
        timezone: options.timezone,
        coverImage: coverUrl,
        recurrence: options.recurrence,
      });

      return { success: result.success, message: result.message };
    } catch (error) {
      return { success: false, message: `Failed to edit event: ${(error as Error).message}` };
    }
  }

  /** List calendar events */
  async listEvents(groupSlug: string): Promise<{
    success: boolean;
    message: string;
    events: { id: string; title: string; startTime: string; endTime: string }[];
  }> {
    try {
      const page = await this.browser.getPage();
      await page.goto(`https://www.skool.com/${groupSlug}/calendar`);
      await page.waitForTimeout(3000);

      const events = await page.evaluate(() => {
        const script = document.querySelector("script#__NEXT_DATA__");
        if (!script) return [];
        const d = JSON.parse(script.textContent || "{}");
        const evts = d?.props?.pageProps?.events || [];
        return evts.map((e: Record<string, unknown>) => ({
          id: (e.id as string) || "",
          title: ((e.metadata as Record<string, unknown>)?.title as string) || "",
          startTime: (e.startTime as string) || (e.start_time as string) || "",
          endTime: (e.endTime as string) || (e.end_time as string) || "",
        }));
      });

      return {
        success: true,
        message: `${events.length} event(s) found`,
        events,
      };
    } catch (error) {
      return { success: false, message: `Failed to list events: ${(error as Error).message}`, events: [] };
    }
  }

  /** Delete a calendar event */
  async deleteEvent(eventId: string): Promise<OperationResult> {
    try {
      const result = await this.api.deleteEvent(eventId);
      return { success: result.success, message: result.message };
    } catch (error) {
      return { success: false, message: `Failed to delete event: ${(error as Error).message}` };
    }
  }

  /** Update group settings and/or landing page description */
  async editAbout(options: {
    group: string;
    description?: string;
    aboutDescription?: string;
    name?: string;
  }): Promise<OperationResult> {
    if (!options.description && !options.aboutDescription && !options.name) {
      return { success: false, message: "Nothing to update. Provide --description, --about, or --name." };
    }

    try {
      const { groupId } = await this.discoverGroupIds(options.group);
      if (!groupId) {
        return { success: false, message: "Could not discover group ID." };
      }

      const results: string[] = [];

      // Update Settings > General description and/or name
      if (options.description || options.name) {
        const settings: Record<string, unknown> = {};
        if (options.description) settings.description = options.description;
        if (options.name) settings.display_name = options.name;
        const r = await this.api.updateGroup(groupId, settings);
        results.push(r.success ? "Settings updated" : `Settings failed: ${r.message}`);
      }

      // Update About page landing description
      if (options.aboutDescription) {
        const r = await this.api.updateLandingPageDescription(groupId, options.aboutDescription);
        results.push(r.success ? "About page updated" : `About failed: ${r.message}`);
      }

      return { success: true, message: results.join(". ") };
    } catch (error) {
      return { success: false, message: `Failed to edit about: ${(error as Error).message}` };
    }
  }

  /** Get group analytics */
  async getAnalytics(groupSlug: string): Promise<{
    success: boolean;
    message: string;
    data: { members: number; conversion: number; visitors: number; signups: number; mrr: number | null };
  }> {
    try {
      const { groupId } = await this.discoverGroupIds(groupSlug);
      if (!groupId) {
        return { success: false, message: "Could not discover group ID.", data: { members: 0, conversion: 0, visitors: 0, signups: 0, mrr: null } };
      }

      const analytics = await this.api.getAnalytics(groupId);
      return {
        success: true,
        message: "Analytics retrieved",
        data: analytics,
      };
    } catch (error) {
      return {
        success: false,
        message: `Failed to get analytics: ${(error as Error).message}`,
        data: { members: 0, conversion: 0, visitors: 0, signups: 0, mrr: null },
      };
    }
  }

  /** Get leaderboard rankings */
  async getLeaderboard(
    groupSlug: string,
    period: "all" | "30d" | "7d" = "all"
  ): Promise<{
    success: boolean;
    message: string;
    users: { name: string; points: number; level: number }[];
    levels: { number: number; name: string; percentOfMembers: number }[];
  }> {
    try {
      const page = await this.browser.getPage();
      await page.goto(`https://www.skool.com/${groupSlug}/-/leaderboards`);
      await page.waitForTimeout(3000);

      const data = await page.evaluate(
        ({ p }) => {
          const script = document.querySelector("script#__NEXT_DATA__");
          if (!script) return { users: [], levels: [] };
          const d = JSON.parse(script.textContent || "{}");
          const pp = d?.props?.pageProps || {};

          const periodMap: Record<string, string> = {
            all: "allTime",
            "30d": "past30Days",
            "7d": "past7Days",
          };
          const key = periodMap[p] || "allTime";
          const raw = (pp as Record<string, unknown>)[key] as Record<string, unknown> | undefined;
          const users = ((raw?.users as Array<Record<string, unknown>>) || []).map((u) => ({
            name: (u.name as string) || "",
            points: ((u.metadata as Record<string, unknown>)?.points as number) || 0,
            level: ((u.metadata as Record<string, unknown>)?.level as number) || 1,
          }));
          const levels = (pp.groupLevels as Array<Record<string, unknown>>) || [];
          return {
            users,
            levels: levels.map((l) => ({
              number: (l.number as number) || 0,
              name: (l.name as string) || "",
              percentOfMembers: (l.percentOfMembers as number) || 0,
            })),
          };
        },
        { p: period }
      );

      return {
        success: true,
        message: `${data.users.length} user(s) in leaderboard`,
        users: data.users,
        levels: data.levels,
      };
    } catch (error) {
      return {
        success: false,
        message: `Failed to get leaderboard: ${(error as Error).message}`,
        users: [],
        levels: [],
      };
    }
  }

  async getPosts(
    groupSlug: string
  ): Promise<{ success: boolean; posts: SkoolPost[] }> {
    try {
      const page = await this.browser.getPage();
      await page.goto(`https://www.skool.com/${groupSlug}`);
      await page.waitForTimeout(3000);

      const posts = await page.evaluate(
        ({ slug }) => {
          const script = document.querySelector("script#__NEXT_DATA__");
          if (!script) return [];
          const d = JSON.parse(script.textContent || "{}");
          const pp = d?.props?.pageProps || {};
          const trees = pp.postTrees || [];
          const labels = pp.currentGroup?.labels || [];
          const labelMap: Record<string, string> = {};
          for (const l of labels) {
            if (l?.id && l?.metadata?.displayName) {
              labelMap[l.id] = l.metadata.displayName;
            }
          }
          return trees.map((t: Record<string, unknown>) => {
            const p = t.post as Record<string, unknown> || t;
            const meta = (p?.metadata || {}) as Record<string, unknown>;
            const user = (t.user || {}) as Record<string, unknown>;
            return {
              id: String(p.id || ""),
              title: String(meta.title || ""),
              author: String(user.name || ""),
              category: labelMap[String(meta.labels || "")] || "",
              likes: Number(meta.num_likes || 0),
              comments: Number(meta.num_comments || 0),
              preview: String(meta.content || "").slice(0, 100),
              url: `/${slug}/${String(p.name || "")}`,
            };
          });
        },
        { slug: groupSlug }
      );

      return { success: true, posts };
    } catch (error) {
      return { success: false, posts: [] };
    }
  }

  /** Get categories from a community */
  async getCategories(
    groupSlug: string
  ): Promise<{ success: boolean; categories: string[] }> {
    try {
      const cats = await this.getCategoriesFromApi(groupSlug);
      return { success: true, categories: cats.map((c) => c.name) };
    } catch {
      return { success: false, categories: [] };
    }
  }

  // ----------------------------------------------------------
  // Members
  // ----------------------------------------------------------

  /** Get members from a community */
  async getMembers(
    groupSlug: string,
    search?: string
  ): Promise<{ success: boolean; members: SkoolMember[] }> {
    try {
      const url = search
        ? `https://www.skool.com/${groupSlug}/-/members?q=${encodeURIComponent(search)}`
        : `https://www.skool.com/${groupSlug}/-/members`;

      const nextData = await this.api.fetchNextData(url);
      if (!nextData) return { success: false, members: [] };

      const pageProps = (
        (nextData as Record<string, unknown>).props as Record<string, unknown>
      )?.pageProps as Record<string, unknown> | undefined;
      const users = (pageProps?.users || []) as Array<Record<string, unknown>>;

      const members: SkoolMember[] = users.map((u) => {
        const meta = (u.metadata || {}) as Record<string, string>;
        const member = (u.member || {}) as Record<string, string>;
        let spData = { pts: 0, lv: 1 };
        try { spData = JSON.parse(meta.spData || "{}"); } catch { /* ignore */ }
        return {
          id: String(u.id || ""),
          name: String(u.name || ""),
          firstName: String(u.firstName || ""),
          lastName: String(u.lastName || ""),
          bio: String(meta.bio || ""),
          level: Number((spData as Record<string, number>).lv || 1),
          points: Number((spData as Record<string, number>).pts || 0),
          contributions: 0,
          role: String(member.role || "member"),
          joinedAt: String(member.createdAt || ""),
          photoUrl: String(meta.pictureProfile || ""),
        };
      });

      return { success: true, members };
    } catch {
      return { success: false, members: [] };
    }
  }

  /**
   * Fetch a Skool page's __NEXT_DATA__ with the saved session, or a
   * classified failure. Read-only. Used by the group watcher.
   */
  fetchPageData(url: string): Promise<PageFetch> {
    return this.api.fetchPageData(url);
  }

  /** Whether Skool still accepts the saved session ("unknown" if the check could not be made). */
  checkSessionStatus(): Promise<"valid" | "expired" | "unknown"> {
    return this.api.checkSessionStatus();
  }

  /** When the saved session expires, if known. */
  getSessionInfo(): SessionInfo {
    return this.api.getSessionInfo();
  }

  /** The user id of the account that owns the saved session (no network). */
  getSelfId(): string | null {
    return this.api.getSelfId();
  }

  /** Read from Skool's JSON API with the saved session, classified. Never throws. */
  apiGet(path: string): Promise<ApiResult> {
    return this.api.apiGet(path);
  }

  /** Write to Skool's JSON API with the saved session, classified. Only `skool reply` uses it. */
  apiPost(path: string, body: Record<string, unknown>): Promise<ApiResult> {
    return this.api.apiPost(path, body);
  }

  /** Get pending membership requests (requires admin/moderator auth) */
  async getPendingMembers(
    groupSlug: string
  ): Promise<{ success: boolean; pending: PendingMember[] }> {
    try {
      const url = `https://www.skool.com/${groupSlug}/-/members?tab=pending`;

      const nextData = await this.api.fetchNextData(url);
      if (!nextData) return { success: false, pending: [] };

      const pageProps = (
        (nextData as Record<string, unknown>).props as Record<string, unknown>
      )?.pageProps as Record<string, unknown> | undefined;
      const users = (pageProps?.users || []) as Array<Record<string, unknown>>;

      const pending: PendingMember[] = users.map((u) => {
        const meta = (u.metadata || {}) as Record<string, string>;
        const member = (u.member || {}) as Record<string, unknown>;
        const memberMeta = (member.metadata || {}) as Record<string, unknown>;

        // Extract membership questions/answers if present
        let questions: { question: string; answer: string }[] | undefined;
        const answers = memberMeta.answers as Array<{ question: string; answer: string }> | undefined;
        if (answers && Array.isArray(answers) && answers.length > 0) {
          questions = answers;
        }

        return {
          id: String(u.id || ""),
          name: String(u.name || ""),
          firstName: String(u.firstName || ""),
          lastName: String(u.lastName || ""),
          bio: String(meta.bio || ""),
          photoUrl: String(meta.pictureProfile || ""),
          requestedAt: String(member.createdAt || ""),
          questions,
        };
      });

      return { success: true, pending };
    } catch {
      return { success: false, pending: [] };
    }
  }

  // ----------------------------------------------------------
  // User / Profile
  // ----------------------------------------------------------

  /** Get the authenticated user's userId from the JWT cookie */
  private async getUserId(): Promise<string> {
    if (this.cachedUserId) return this.cachedUserId;

    const page = await this.browser.getPage();
    // Ensure we have a page loaded to access cookies
    if (page.url() === "about:blank") {
      await page.goto("https://www.skool.com", { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(2000);
    }

    const cookies = await page.context().cookies();
    const authCookie = cookies.find((c) => c.name === "auth_token");
    if (authCookie) {
      try {
        const payload = JSON.parse(
          Buffer.from(authCookie.value.split(".")[1], "base64").toString()
        );
        this.cachedUserId = payload.user_id || payload.sub || payload.id || "";
      } catch { /* ignore */ }
    }
    return this.cachedUserId;
  }

  /** Get the authenticated user's profile */
  async getProfile(): Promise<{ success: boolean; message: string; profile: UserProfile | null }> {
    try {
      const result = await this.api.getSelf();
      if (result.status !== 200) {
        return { success: false, message: `Failed to get profile: ${JSON.stringify(result.data)}`, profile: null };
      }

      const d = result.data;
      const meta = (d.metadata || {}) as Record<string, unknown>;

      const profile: UserProfile = {
        id: String(d.id || ""),
        firstName: String(d.first_name || ""),
        lastName: String(d.last_name || ""),
        username: String(d.name || ""),
        email: String(d.email || ""),
        bio: String(meta.bio || ""),
        location: String(meta.location || ""),
        website: String(meta.link_website || ""),
        photoUrl: String(meta.picture_profile || ""),
        socialLinks: {
          twitter: String(meta.link_twitter || ""),
          instagram: String(meta.link_instagram || ""),
          linkedin: String(meta.link_linkedin || ""),
          facebook: String(meta.link_facebook || ""),
          youtube: String(meta.link_youtube || ""),
        },
        theme: String(meta.theme || ""),
        timezone: String(meta.timezone || ""),
        createdAt: String(d.created_at || ""),
      };

      return { success: true, message: "Profile retrieved", profile };
    } catch (error) {
      return { success: false, message: `Failed to get profile: ${(error as Error).message}`, profile: null };
    }
  }

  /** List the authenticated user's communities */
  async listCommunities(): Promise<{ success: boolean; message: string; communities: UserCommunity[] }> {
    try {
      const userId = await this.getUserId();
      const result = await this.api.getSelfGroups();
      if (result.status !== 200) {
        return { success: false, message: `Failed to list communities: ${JSON.stringify(result.data)}`, communities: [] };
      }

      const groups = (result.data.groups || []) as Array<Record<string, unknown>>;
      const communities: UserCommunity[] = groups.map((g) => {
        const meta = (g.metadata || {}) as Record<string, unknown>;
        return {
          id: String(g.id || ""),
          name: String(g.name || ""),
          displayName: String(meta.display_name || g.name || ""),
          description: String(meta.description || ""),
          memberCount: Number(meta.member_count || 0),
          logoUrl: String(meta.logo_url || ""),
          color: String(meta.color || ""),
          isOwner: String(meta.created_by || "") === userId,
        };
      });

      return { success: true, message: `Found ${communities.length} communities`, communities };
    } catch (error) {
      return { success: false, message: `Failed to list communities: ${(error as Error).message}`, communities: [] };
    }
  }

  /** Edit the authenticated user's profile */
  async editProfile(options: EditProfileOptions): Promise<OperationResult> {
    try {
      const userId = await this.getUserId();
      if (!userId) {
        return { success: false, message: "Could not determine user ID. Are you logged in?" };
      }

      const fieldMap: Record<string, string> = {
        bio: "bio",
        location: "location",
        website: "link_website",
        twitter: "link_twitter",
        instagram: "link_instagram",
        linkedin: "link_linkedin",
        facebook: "link_facebook",
        youtube: "link_youtube",
      };

      const updates: string[] = [];

      // Handle photo upload first
      if (options.photo) {
        const uploaded = await this.api.uploadFile(options.photo, userId);
        if (!uploaded) {
          return { success: false, message: "Failed to upload photo" };
        }
        // Update both profile and bubble photos
        const profileResult = await this.api.updateProfileField(userId, "picture_profile", uploaded.readUrl);
        if (!profileResult.success) return profileResult;
        const bubbleResult = await this.api.updateProfileField(userId, "picture_bubble", uploaded.readUrl);
        if (!bubbleResult.success) return bubbleResult;
        updates.push("photo");
      }

      // Handle text fields
      for (const [optKey, apiField] of Object.entries(fieldMap)) {
        const value = options[optKey as keyof EditProfileOptions];
        if (value !== undefined) {
          const result = await this.api.updateProfileField(userId, apiField, value);
          if (!result.success) {
            return { success: false, message: result.message };
          }
          updates.push(optKey);
        }
      }

      if (updates.length === 0) {
        return { success: false, message: "No fields to update. Provide at least one option." };
      }

      return { success: true, message: `Profile updated: ${updates.join(", ")}` };
    } catch (error) {
      return { success: false, message: `Failed to edit profile: ${(error as Error).message}` };
    }
  }

  // ----------------------------------------------------------
  // Notifications
  // ----------------------------------------------------------

  /** Get notifications */
  async getNotifications(): Promise<{ success: boolean; message: string; notifications: SkoolNotification[] }> {
    try {
      const result = await this.api.getNotifications();
      if (result.status !== 200) {
        return { success: false, message: `Failed: ${JSON.stringify(result.data)}`, notifications: [] };
      }

      const messages = (result.data.messages || []) as Array<Record<string, unknown>>;
      const notifications: SkoolNotification[] = messages.map((m) => {
        const meta = (m.metadata || {}) as Record<string, unknown>;
        let data: Record<string, unknown> = {};
        try { data = JSON.parse(String(meta.data || "{}")); } catch { /* ignore */ }

        return {
          id: String(m.id || ""),
          action: String(m.action || ""),
          displayName: String(data.display_name || ""),
          text: String(data.text || ""),
          groupName: String(data.group_display_name || ""),
          link: String(data.link_as || ""),
          unread: Boolean(m.unread),
          createdAt: String(m.created_at || ""),
        };
      });

      return { success: true, message: `${notifications.length} notifications`, notifications };
    } catch (error) {
      return { success: false, message: `Failed: ${(error as Error).message}`, notifications: [] };
    }
  }

  /** Get the first group slug for navigation */
  private async getFirstGroupSlug(): Promise<string> {
    const result = await this.api.getSelfGroups();
    if (result.status === 200) {
      const groups = (result.data.groups || []) as Array<Record<string, unknown>>;
      if (groups.length > 0) return String(groups[0].name || "");
    }
    return "";
  }

  /** Navigate to a group page (needed for top-bar UI elements) */
  private async navigateToGroup(): Promise<void> {
    const page = await this.browser.getPage();
    const slug = await this.getFirstGroupSlug();
    if (!slug) throw new Error("No groups found. Are you logged in?");
    await page.goto(`https://www.skool.com/${slug}`, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(5000);
  }

  /** Click a top-bar icon button by position (0=chat, 1=bell, 2=avatar) */
  private async clickTopBarButton(index: number): Promise<boolean> {
    const page = await this.browser.getPage();
    return page.evaluate((idx) => {
      const buttons = Array.from(document.querySelectorAll("button"));
      // Filter to top-right buttons with SVGs (chat and bell icons)
      const topBarBtns = buttons
        .filter((btn) => {
          const rect = btn.getBoundingClientRect();
          return rect.y > 0 && rect.y < 60 && rect.x > 950 && btn.querySelector("svg");
        })
        .sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x);

      if (topBarBtns[idx]) {
        topBarBtns[idx].click();
        return true;
      }
      return false;
    }, index);
  }

  /** Mark all notifications as read via API */
  async markNotificationsRead(): Promise<OperationResult> {
    try {
      return await this.api.markNotificationsRead();
    } catch (error) {
      return { success: false, message: `Failed: ${(error as Error).message}` };
    }
  }

  // ----------------------------------------------------------
  // Chat
  // ----------------------------------------------------------

  /** List chat channels (DM conversations) */
  async getChats(): Promise<{ success: boolean; message: string; channels: ChatChannel[] }> {
    try {
      const result = await this.api.getChatChannels();
      if (result.status !== 200) {
        return { success: false, message: `Failed: ${JSON.stringify(result.data)}`, channels: [] };
      }

      const raw = (result.data.channels || []) as Array<Record<string, unknown>>;
      const channels: ChatChannel[] = raw.map((ch) => {
        const user = (ch.user || {}) as Record<string, unknown>;
        const userMeta = (user.metadata || {}) as Record<string, unknown>;
        const chMeta = (ch.metadata || {}) as Record<string, unknown>;

        return {
          id: String(ch.id || ""),
          userName: `${String(user.name || "")}`,
          userBio: String(userMeta.bio || "").split("\n")[0].slice(0, 80),
          userPhotoUrl: String(userMeta.picture_bubble || ""),
          lastMessageAt: String(ch.last_message_at || ""),
          unreadCount: Number(chMeta.num_unread || 0),
          lastMessagePreview: "",
        };
      });

      return { success: true, message: `${channels.length} conversations`, channels };
    } catch (error) {
      return { success: false, message: `Failed: ${(error as Error).message}`, channels: [] };
    }
  }

  /** Get messages from a chat channel */
  async getChatMessages(
    channelId: string
  ): Promise<{ success: boolean; message: string; messages: ChatMessage[] }> {
    try {
      const result = await this.api.getChatMessages(channelId);
      if (result.status !== 200) {
        return { success: false, message: `Failed: ${JSON.stringify(result.data)}`, messages: [] };
      }

      const raw = (result.data.messages || []) as Array<Record<string, unknown>>;
      const messages: ChatMessage[] = raw.map((m) => {
        const meta = (m.metadata || {}) as Record<string, unknown>;
        return {
          id: String(m.id || ""),
          content: String(meta.content || ""),
          senderId: String(meta.src || ""),
          receiverId: String(meta.dst || ""),
          createdAt: String(m.created_at || ""),
        };
      });

      return { success: true, message: `${messages.length} messages`, messages };
    } catch (error) {
      return { success: false, message: `Failed: ${(error as Error).message}`, messages: [] };
    }
  }

  /** Send a chat message via Playwright UI automation */
  async sendChatMessage(
    channelId: string,
    message: string
  ): Promise<OperationResult> {
    try {
      // Get the target user's name from the channel
      const chatsResult = await this.api.getChatChannels();
      const channels = (chatsResult.data.channels || []) as Array<Record<string, unknown>>;
      const targetChannel = channels.find((ch) => ch.id === channelId);
      if (!targetChannel) {
        return { success: false, message: `Channel ${channelId} not found` };
      }

      const user = (targetChannel.user || {}) as Record<string, unknown>;
      const userName = String(user.name || "");
      // Extract first part of slug name for search (e.g. "thomas" from "thomas-freund-8910")
      const searchTerm = userName.split("-")[0];

      await this.navigateToGroup();
      const page = await this.browser.getPage();

      // Open chat panel (index 0: first SVG button in top-right)
      const chatClicked = await this.clickTopBarButton(0);
      if (!chatClicked) {
        return { success: false, message: "Could not find chat icon" };
      }
      await page.waitForTimeout(4000);

      // Wait for chat panel to load, then click the conversation row
      const convClicked = await page.evaluate((term) => {
        const allEls = Array.from(document.querySelectorAll("div"));
        for (const el of allEls) {
          const text = (el.textContent || "").toLowerCase();
          // Match the conversation row by user name and reasonable dimensions
          if (text.includes(term.toLowerCase()) && !text.includes("search")) {
            const rect = el.getBoundingClientRect();
            const style = window.getComputedStyle(el);
            if (rect.width > 100 && rect.height > 30 && rect.height < 80 && rect.x > 700 && style.cursor === "pointer") {
              (el as HTMLElement).click();
              return true;
            }
          }
        }
        return false;
      }, searchTerm);

      if (!convClicked) {
        return { success: false, message: `Could not find conversation for "${searchTerm}" in chat panel` };
      }
      await page.waitForTimeout(4000);

      // Find the chat textarea (Skool uses <textarea placeholder="Message {name}">)
      const chatInput = page.locator('textarea[placeholder^="Message"]').first();
      if (await chatInput.count() === 0) {
        return { success: false, message: "Could not find chat message input" };
      }

      await chatInput.click();
      await page.waitForTimeout(300);
      await chatInput.fill(message);
      await page.waitForTimeout(300);
      await page.keyboard.press("Enter");
      await page.waitForTimeout(3000);

      return { success: true, message: "Message sent" };
    } catch (error) {
      return { success: false, message: `Failed: ${(error as Error).message}` };
    }
  }

  // ----------------------------------------------------------
  // Lifecycle
  // ----------------------------------------------------------

  /** Close the browser and cleanup */
  async close(): Promise<void> {
    await this.browser.close();
  }
}

// Re-export types for programmatic API users
export type {
  CreateLessonOptions,
  CreatePostOptions,
  EditProfileOptions,
  OperationResult,
  SkoolPost,
  SkoolMember,
  SkoolNotification,
  UserProfile,
  UserCommunity,
  ChatChannel,
  ChatMessage,
} from "./types.js";
