const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const storage = {
  get(key, fallback) {
    try {
      return JSON.parse(localStorage.getItem(key)) ?? fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {}
  },
};
function clearDemoEntries() {
  for (const key of ["lb-votes", "lb-cloud-votes"]) {
    const votes = storage.get(key, {});
    let changed = false;
    for (const id of Object.keys(votes)) {
      if (/^demo-\d+$/.test(id)) {
        delete votes[id];
        changed = true;
      }
    }
    if (changed) storage.set(key, votes);
  }
  try {
    localStorage.removeItem("lb-demo-created-at");
  } catch {}
}
clearDemoEntries();
const appConfig = window.APP_CONFIG ?? {};
const config = appConfig.supabase;
const DAY_MS = 24 * 60 * 60 * 1000;
function postExpiry(post) {
  const createdAt = Date.parse(post.created_at);
  const savedExpiry = Date.parse(post.expires_at);
  return Number.isFinite(createdAt)
    ? createdAt + DAY_MS
    : Number.isFinite(savedExpiry)
      ? savedExpiry
      : Infinity;
}
function isTransientSupabaseError(error) {
  const status = Number(
    error?.status ?? error?.statusCode ?? error?.context?.status,
  );
  if (
    [408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526].includes(
      status,
    )
  )
    return true;
  return /failed to fetch|fetch failed|networkerror|network request failed|timed? ?out|temporar(?:y|ily)|\b(?:502|503|504|520|521|522|523|524|525|526)\b/i.test(
    String(error?.message ?? error),
  );
}
let supabaseClient = null;
let supabaseConnectionError = null;
let supabaseReady = appConfig.dataMode !== "supabase";
let localOnly = appConfig.dataMode !== "supabase";
function useLocalMode(error) {
  if (error) console.warn("Switching to browser-only storage:", error);
  if (supabaseClient && typeof state !== "undefined") {
    const savedPosts = storage.get("lb-posts", []);
    const posts = Array.isArray(savedPosts) ? savedPosts : [];
    for (const item of state.cases) {
      if (posts.some((post) => post.id === item.id)) continue;
      posts.push({
        id: item.id,
        title: item.title,
        body: item.description,
        case_type: item.caseType,
        a: item.optionA,
        b: item.optionB,
        owner_id: voterId,
        created_at: item.createdAt,
        expires_at: item.expiresAt,
      });
    }
    storage.set("lb-posts", posts);
    if (state.modal.caseId && state.modal.replies.length) {
      const savedReplies = storage.get("lb-replies", []);
      const replies = Array.isArray(savedReplies) ? savedReplies : [];
      storage.set(
        "lb-replies",
        replies.concat(
          state.modal.replies.filter(
            (reply) => !replies.some((saved) => saved.id === reply.id),
          ),
        ),
      );
    }
  }
  supabaseClient = null;
  supabaseConnectionError = null;
  supabaseReady = true;
  localOnly = true;
  const status = $("#boardStatus");
  if (status)
    status.textContent =
      "공유 데이터베이스에 연결할 수 없어 이 브라우저에만 저장합니다.";
}
async function connectSupabaseIfConfigured() {
  if (appConfig.dataMode !== "supabase") return;
  const ready =
    config?.url &&
    config?.publishableKey &&
    !config.url.includes("YOUR_PROJECT") &&
    !config.publishableKey.includes("YOUR_");
  if (!ready) throw new Error("Supabase URL or publishable key is missing.");

  if (!window.supabase?.createClient) {
    await new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2";
      script.onload = resolve;
      script.onerror = () =>
        reject(new Error("Supabase 라이브러리를 불러오지 못했어요."));
      document.head.append(script);
    });
  }
  if (!window.supabase?.createClient)
    throw new Error("Supabase client library did not load.");
  supabaseClient = window.supabase.createClient(config.url, config.publishableKey);
  supabaseReady = true;
  localOnly = false;
}
const voterId = (() => {
  let id = storage.get("lb-voter-id", "");
  if (!id) {
    id = crypto.randomUUID
      ? crypto.randomUUID()
      : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
          const r = (Math.random() * 16) | 0;
          return (c === "x" ? r : (r & 3) | 8).toString(16);
        });
    storage.set("lb-voter-id", id);
  }
  return id;
})();

// UI state is separated by the interaction it controls.
const state = {
  cases: [],
  results: [],
  deadline: {
    interval: 0,
    refreshing: false,
    boardSyncInterval: 0,
    syncingCases: false,
    serverOffsetMs: 0,
    syncInterval: 0,
  },
  modal: {
    caseId: null,
    step: "closed",
    timer: 0,
    refreshTimer: 0,
    submittingVote: false,
    submittingReply: false,
    replies: [],
  },
  form: { submitting: false, values: {} },
  userVotes: storage.get(supabaseClient ? "lb-cloud-votes" : "lb-votes", {}),
};

class CaseRepository {
  async voteTotals() {
    if (!supabaseClient) return {};
    const { data, error } = await supabaseClient.rpc("get_balance_vote_totals");
    if (error) throw error;
    return Object.fromEntries(
      (data || []).map((row) => [
        row.case_id,
        {
          a: Number(row.a_votes) || 0,
          b: Number(row.b_votes) || 0,
        },
      ]),
    );
  }

  async replyCounts(caseIds) {
    if (!caseIds.length) return {};
    if (!supabaseClient) {
      const replies = storage.get("lb-replies", []);
      return (Array.isArray(replies) ? replies : []).reduce((counts, reply) => {
        if (caseIds.includes(reply.case_id))
          counts[reply.case_id] = (counts[reply.case_id] || 0) + 1;
        return counts;
      }, {});
    }
    try {
      const { data, error } = await supabaseClient
        .from("balance_replies")
        .select("case_id")
        .in("case_id", caseIds);
      if (error) throw error;
      return (data || []).reduce((counts, reply) => {
        counts[reply.case_id] = (counts[reply.case_id] || 0) + 1;
        return counts;
      }, {});
    } catch (error) {
      useLocalMode(error);
      return this.replyCounts(caseIds);
    }
  }

  async listReplies(caseId) {
    if (!supabaseClient) {
      const replies = storage.get("lb-replies", []);
      return (Array.isArray(replies) ? replies : [])
        .filter((reply) => reply.case_id === caseId)
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    }
    try {
      const { data, error } = await supabaseClient
        .from("balance_replies")
        .select("id,case_id,body,created_at")
        .eq("case_id", caseId)
        .order("created_at", { ascending: true });
      if (error) throw error;
      return data || [];
    } catch (error) {
      useLocalMode(error);
      return this.listReplies(caseId);
    }
  }

  async createReply(caseId, body) {
    if (!supabaseClient) {
      const reply = {
        id: `reply-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        case_id: caseId,
        body,
        created_at: new Date().toISOString(),
      };
      const replies = storage.get("lb-replies", []);
      storage.set("lb-replies", [
        ...(Array.isArray(replies) ? replies : []),
        reply,
      ]);
      return reply;
    }
    try {
      const { data, error } = await supabaseClient
        .from("balance_replies")
        .insert({ case_id: caseId, body })
        .select("id,case_id,body,created_at")
        .single();
      if (error) throw error;
      return data;
    } catch (error) {
      useLocalMode(error);
      return this.createReply(caseId, body);
    }
  }

  async list() {
    const now = Date.now() + state.deadline.serverOffsetMs;
    if (!supabaseClient) {
      const posts = storage.get("lb-posts", []);
      return [
        ...(Array.isArray(posts) ? posts : [])
          .filter((post) => postExpiry(post) > now)
          .map((post) => ({
            id: post.id,
            title: post.title,
            description: post.body ?? post.description,
            caseType: post.case_type ?? "balance",
            optionA: post.a ?? post.optionA,
            optionB: post.b ?? post.optionB,
            createdAt: post.created_at ?? new Date().toISOString(),
            expiresAt: Number.isFinite(postExpiry(post))
              ? new Date(postExpiry(post)).toISOString()
              : null,
            votes: {
              a: state.userVotes[post.id] === "a" ? 1 : 0,
              b: state.userVotes[post.id] === "b" ? 1 : 0,
            },
            source: "local",
          })),
      ];
    }

    let rows;
    try {
      const response = await supabaseClient
        .from("balance_cases")
        .select("id,title,body,case_type,choice_a,choice_b,created_at")
        .order("created_at", { ascending: false })
        .limit(100);
      if (response.error) throw response.error;
      rows = response.data;
    } catch (error) {
      useLocalMode(error);
      return this.list();
    }
    // Vote totals are optional; their RPC must not hide saved concerns.
    let totals = [];
    try {
      const response = await supabaseClient.rpc("get_balance_vote_totals");
      if (response.error) throw response.error;
      totals = response.data || [];
    } catch (error) {
      console.warn("Could not load vote totals:", error);
    }
    const totalsById = Object.fromEntries(
      (totals || []).map((row) => [row.case_id, row]),
    );
    const sharedCases = (rows || []).map((row) => ({
      id: row.id,
      title: row.title,
      description: row.body,
      caseType: row.case_type ?? "balance",
      optionA: row.choice_a,
      optionB: row.choice_b,
      createdAt: row.created_at,
      expiresAt: new Date(Date.parse(row.created_at) + DAY_MS).toISOString(),
      votes: {
        a: Number(totalsById[row.id]?.a_votes) || 0,
        b: Number(totalsById[row.id]?.b_votes) || 0,
      },
      source: "remote",
    }));
    return sharedCases.filter((item) => Date.parse(item.expiresAt) > now);
  }

  async listOwnResults() {
    const now = Date.now() + state.deadline.serverOffsetMs;
    if (supabaseClient) {
      const { data: rows, error } = await supabaseClient
        .from("balance_cases")
        .select("id,title,body,case_type,choice_a,choice_b,created_at")
        .order("created_at", { ascending: false })
        .limit(1000);
      if (error) throw error;
      let totals = {};
      try {
        totals = await this.voteTotals();
      } catch (totalsError) {
        console.warn("Could not load archived vote totals:", totalsError);
      }
      const expiredRows = (rows || []).filter(
        (row) => Date.parse(row.created_at) + DAY_MS <= now,
      );
      const replyCounts = await this.replyCounts(
        expiredRows.map((row) => row.id),
      );
      return expiredRows.map((row) => ({
        id: row.id,
        title: row.title,
        caseType: row.case_type ?? "balance",
        optionA: row.choice_a,
        optionB: row.choice_b,
        votes: totals[row.id] || { a: 0, b: 0 },
        replyCount: replyCounts[row.id] || 0,
        expiredAt: new Date(Date.parse(row.created_at) + DAY_MS).toISOString(),
      }));
    }
    const posts = storage.get("lb-posts", []);
    const archivedReplies = storage.get("lb-replies", []);
    const archivedPosts = (Array.isArray(posts) ? posts : [])
      .filter((post) => post.owner_id === voterId && postExpiry(post) <= now)
      .map((post) => ({
        id: post.id,
        title: post.title,
        caseType: post.case_type ?? "balance",
        optionA: post.a ?? post.optionA,
        optionB: post.b ?? post.optionB,
        votes: {
          a: state.userVotes[post.id] === "a" ? 1 : 0,
          b: state.userVotes[post.id] === "b" ? 1 : 0,
        },
        replyCount: archivedReplies.filter((reply) => reply.case_id === post.id)
          .length,
        expiredAt: new Date(postExpiry(post)).toISOString(),
      }));
    return archivedPosts;
  }

  async create(values) {
    if (!supabaseClient) {
      const createdAt = new Date();
      const post = {
        id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        title: values.title,
        body: values.description,
        case_type: values.caseType,
        a: values.caseType === "balance" ? values.optionA : null,
        b: values.caseType === "balance" ? values.optionB : null,
        owner_id: voterId,
        created_at: createdAt.toISOString(),
        expires_at: new Date(createdAt.getTime() + DAY_MS).toISOString(),
      };
      const posts = storage.get("lb-posts", []);
      storage.set("lb-posts", [post, ...(Array.isArray(posts) ? posts : [])]);
      return {
        ...post,
        description: post.body,
        caseType: post.case_type,
        optionA: post.a,
        optionB: post.b,
        createdAt: post.created_at,
        expiresAt: post.expires_at,
        votes: { a: 0, b: 0 },
        source: "local",
      };
    }
    const postId = crypto.randomUUID
      ? crypto.randomUUID()
      : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
          const random = (Math.random() * 16) | 0;
          return (char === "x" ? random : (random & 3) | 8).toString(16);
        });
    const post = {
      id: postId,
      title: values.title,
      body: values.description,
      case_type: values.caseType,
      choice_a: values.caseType === "balance" ? values.optionA : null,
      choice_b: values.caseType === "balance" ? values.optionB : null,
    };
    const columns = "id,title,body,case_type,choice_a,choice_b,created_at";
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const { data, error } = await supabaseClient
            .from("balance_cases")
            .insert(post)
            .select(columns)
            .single();
          if (error?.code === "23505") {
            // A prior attempt may have reached the database but lost its reply.
            const { data: existing, error: lookupError } = await supabaseClient
              .from("balance_cases")
              .select(columns)
              .eq("id", postId)
              .maybeSingle();
            if (!lookupError && existing) return this.toCase(existing);
          }
          if (error) throw error;
          return this.toCase(data);
        } catch (error) {
          if (!isTransientSupabaseError(error) || attempt === 2) throw error;
          await new Promise((resolve) =>
            setTimeout(resolve, 500 * 2 ** attempt),
          );
        }
      }
      throw new Error("Supabase did not confirm the concern submission.");
    } catch (error) {
      useLocalMode(error);
      return this.create(values);
    }
  }

  toCase(row) {
    return {
      id: row.id,
      title: row.title,
      description: row.body,
      caseType: row.case_type,
      optionA: row.choice_a,
      optionB: row.choice_b,
      createdAt: row.created_at,
      expiresAt: new Date(Date.parse(row.created_at) + DAY_MS).toISOString(),
      votes: { a: 0, b: 0 },
      source: "remote",
    };
  }

  async vote(caseId, choice) {
    if (!supabaseClient) return;
    try {
      const { error } = await supabaseClient.rpc("cast_balance_vote", {
        p_case_id: caseId,
        p_choice: choice,
        p_voter_id: voterId,
      });
      if (error) throw error;
      return this.voteTotals();
    } catch (error) {
      useLocalMode(error);
    }
  }
}
const repository = new CaseRepository();

function escapeHtml(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[char],
  );
}
function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("is-visible");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(
    () => toast.classList.remove("is-visible"),
    2400,
  );
}
function getCase(id) {
  return state.cases.find((item) => item.id === id);
}

function updateBoard() {
  const grid = $("#letterGrid");
  $("#caseCount").textContent = `편지 ${state.cases.length}개`;
  if (!state.cases.length) {
    grid.innerHTML =
      '<p class="empty-state">아직 도착한 편지가 없어요. 첫 고민을 보내주세요.</p>';
  } else {
    grid.innerHTML = state.cases
      .map(
        (item) => `
      <button class="letter-card" type="button" data-case-id="${escapeHtml(item.id)}" aria-label="${item.caseType === "subjective" ? "주관식 고민" : "밸런스 고민"} 편지 열기: ${escapeHtml(item.title)}">
        <span class="speech-bubble">${escapeHtml(item.title)}</span>
        <span class="card-envelope" aria-hidden="true">
          <img class="card-envelope-state card-envelope-closed" src="assets/latter_close.svg" alt="">
          <img class="card-envelope-state card-envelope-open" src="assets/latter_open.svg" alt="">
        </span>
        <span class="letter-card-caption">${item.caseType === "subjective" ? "주관식 고민" : `밸런스 게임 · ${item.votes.a + item.votes.b}표`}</span>
        <span class="letter-card-timer" data-expiry="${escapeHtml(item.expiresAt ?? "")}" aria-live="off">24h</span>
      </button>`,
      )
      .join("");
    const cards = Array.from(grid.querySelectorAll(".letter-card"));
    for (let i = 0; i < cards.length; i += 4) {
      const row = document.createElement("div");
      row.className = "letter-row";
      if (i + 4 < cards.length) row.classList.add("has-tape");
      grid.insertBefore(row, cards[i]);
      cards.slice(i, i + 4).forEach((card) => row.append(card));
    }
  }
  renderResultArchive();
  renderCaseTimers();
}

function renderResultArchive() {
  const resultList = $("#resultList");
  $("#archiveCount").textContent = state.results.length;
  if (!state.results.length) {
    resultList.innerHTML =
      '<p class="empty-state archive-empty">아직 마감된 고민이 없어요. 등록 후 24시간이 지난 고민과 답변이 이곳에 모여요.</p>';
    return;
  }
  resultList.innerHTML = state.results
    .map((result) => {
      const total = result.votes.a + result.votes.b;
      const percentA = total ? Math.round((result.votes.a / total) * 100) : 0;
      const percentB = total ? 100 - percentA : 0;
      const closedDate = result.expiredAt
        ? new Date(result.expiredAt).toLocaleDateString("ko-KR", {
            timeZone: "Asia/Seoul",
            year: "numeric",
            month: "long",
            day: "numeric",
          })
        : "지난 편지";
      const details =
        result.caseType === "subjective"
          ? `<p class="archive-type">주관식 고민 · 답변 ${result.replyCount || 0}개</p>`
          : `<div class="result-options">
          <p><span>A</span> ${escapeHtml(result.optionA)} <strong>${result.votes.a}표 · ${percentA}%</strong></p>
          <p><span>B</span> ${escapeHtml(result.optionB)} <strong>${result.votes.b}표 · ${percentB}%</strong></p>
        </div>`;
      return `<article class="result-card">
      <h4>${escapeHtml(result.title)}</h4>
      ${details}
      <small>${closedDate} 마감 · ${result.caseType === "subjective" ? `주관식 답변 ${result.replyCount || 0}개` : total ? `총 ${total}표로 마감했어요.` : "투표 없이 마감했어요."}</small>
    </article>`;
    })
    .join("");
}

function renderCaseTimers(now = Date.now() + state.deadline.serverOffsetMs) {
  $$(".letter-card-timer").forEach((timer) => {
    const expiresAt = Date.parse(timer.dataset.expiry);
    const remaining = expiresAt - now;
    if (!Number.isFinite(expiresAt) || remaining <= 0) {
      timer.textContent = "마감 처리 중";
      return;
    }
    const hours = Math.floor(remaining / 3600000);
    const minutes = Math.floor((remaining % 3600000) / 60000);
    const seconds = Math.floor((remaining % 60000) / 1000);
    timer.textContent =
      "마감까지 " +
      String(hours).padStart(2, "0") +
      " : " +
      String(minutes).padStart(2, "0") +
      " : " +
      String(seconds).padStart(2, "0");
  });
}

async function syncSeoulTime() {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(
      "https://worldtime.timezone.io/api/timezone/Asia/Seoul",
      {
        cache: "no-store",
        signal: controller.signal,
      },
    );
    if (!response.ok) throw new Error(`Time API returned ${response.status}`);
    const data = await response.json();
    const receivedAt = Date.now();
    const serverTime = Number(data.unixtime) * 1000;
    if (!Number.isFinite(serverTime))
      throw new Error("Time API returned invalid time data");
    state.deadline.serverOffsetMs = serverTime - (startedAt + receivedAt) / 2;
    renderCaseTimers();
  } catch (error) {
    console.warn("Could not sync Seoul time; using the device clock:", error);
  } finally {
    clearTimeout(timeout);
  }
}

async function refreshAfterDeadline() {
  if (state.deadline.refreshing) return;
  state.deadline.refreshing = true;
  try {
    const [cases, results] = await Promise.all([
      repository.list(),
      repository.listOwnResults(),
    ]);
    state.cases = cases;
    state.results = results;
    if (
      state.modal.caseId &&
      !getCase(state.modal.caseId) &&
      $("#letterModal").open
    )
      $("#letterModal").close();
    updateBoard();
    showToast("24시간이 지나 고민 편지가 마감됐어요.");
  } finally {
    state.deadline.refreshing = false;
  }
}

function startExpiryTimers() {
  clearInterval(state.deadline.interval);
  clearInterval(state.deadline.syncInterval);
  clearInterval(state.deadline.boardSyncInterval);
  syncSeoulTime();
  state.deadline.syncInterval = window.setInterval(
    syncSeoulTime,
    15 * 60 * 1000,
  );
  // Static hosts such as GitHub Pages have no server push channel. Poll the
  // shared table so concerns created in another browser appear automatically.
  state.deadline.boardSyncInterval = window.setInterval(
    refreshSharedCases,
    15 * 1000,
  );
  state.deadline.interval = window.setInterval(() => {
    const nearest = state.cases
      .filter((item) => item.expiresAt)
      .map((item) => Date.parse(item.expiresAt))
      .filter(Number.isFinite)
      .sort((a, b) => a - b)[0];
    if (nearest && nearest <= Date.now() + state.deadline.serverOffsetMs)
      refreshAfterDeadline();
    renderCaseTimers();
  }, 1000);
}

async function refreshSharedCases() {
  if (!supabaseClient || state.deadline.syncingCases) return;
  state.deadline.syncingCases = true;
  try {
    const cases = await repository.list();
    state.cases = cases;
    if (
      state.modal.caseId &&
      !getCase(state.modal.caseId) &&
      $("#letterModal").open
    )
      $("#letterModal").close();
    updateBoard();
    if (state.modal.step === "balance") renderBalance(getCase(state.modal.caseId));
  } catch (error) {
    useLocalMode(error);
    state.cases = await repository.list();
    updateBoard();
  } finally {
    state.deadline.syncingCases = false;
  }
}

function setModalStep(step) {
  state.modal.step = step;
  $("#modalStage").dataset.step = step;
  $("#letterPaper").inert = step === "unfolding" || step === "closed";
  $("#balanceGame").inert = step !== "balance";
  $("#balanceGame").setAttribute("aria-hidden", String(step !== "balance"));
  $("#replySection").inert = step !== "balance";
  $("#replySection").setAttribute("aria-hidden", String(step !== "balance"));
  if (step === "balance") renderBalance(getCase(state.modal.caseId));
}
function clearModalTimer() {
  clearTimeout(state.modal.timer);
  state.modal.timer = 0;
}
function openLetter(id) {
  const item = getCase(id);
  if (!item) return;
  clearModalTimer();
  state.modal.caseId = id;
  state.modal.submittingVote = false;
  state.modal.submittingReply = false;
  state.modal.replies = [];
  $("#modalLabel").textContent =
    item.caseType === "subjective" ? "주관식 고민 편지" : "밸런스 고민 편지";
  $("#modalTitle").textContent = item.title;
  $("#modalDescription").textContent = item.description;
  $("#modalOptionA").textContent = item.optionA || "";
  $("#modalOptionB").textContent = item.optionB || "";
  $("#balanceGame").hidden = item.caseType === "subjective";
  $("#replyInput").value = "";
  $("#replyStatus").textContent = "";
  $("#replyCharCount").textContent = "0 / 500";
  renderReplies();
  setModalStep("closed");
  $("#letterModal").showModal();
  repository
    .listReplies(id)
    .then((replies) => {
      if (state.modal.caseId !== id) return;
      state.modal.replies = replies;
      renderReplies();
    })
    .catch((error) => {
      console.warn("Could not load replies:", error);
      if (state.modal.caseId === id)
        $("#replyStatus").textContent = "답변을 불러오지 못했어요.";
    });
  requestAnimationFrame(() => {
    if ($("#letterModal").open && state.modal.caseId === id)
      setModalStep("unfolding");
  });
  if (supabaseClient) {
    state.modal.refreshTimer = window.setInterval(async () => {
      if (
        state.modal.caseId !== id ||
        state.modal.step !== "balance" ||
        state.modal.submittingVote ||
        state.modal.submittingReply
      )
        return;
      try {
        const current = getCase(id);
        if (!current || state.modal.caseId !== id) return;
        const replies = await repository.listReplies(id);
        if (state.modal.caseId !== id) return;
        state.modal.replies = replies;
        renderReplies();
        if (current.caseType === "balance") {
          const totals = await repository.voteTotals();
          if (state.modal.caseId !== id) return;
          current.votes = totals[id] || { a: 0, b: 0 };
          renderBalance(current);
          updateBoard();
        }
      } catch (error) {
        console.warn("Could not refresh replies or vote totals:", error);
      }
    }, 6000);
  }
  const delay = matchMedia("(prefers-reduced-motion: reduce)").matches
    ? 0
    : 620;
  state.modal.timer = setTimeout(() => {
    setModalStep("paper");
    state.modal.timer = setTimeout(() => setModalStep("balance"), delay);
  }, delay);
}
function closeLetter() {
  clearModalTimer();
  clearInterval(state.modal.refreshTimer);
  state.modal.refreshTimer = 0;
  state.modal.caseId = null;
  state.modal.submittingVote = false;
  state.modal.submittingReply = false;
  state.modal.replies = [];
  setModalStep("closed");
}
function renderReplies() {
  const list = $("#replyList");
  const replies = state.modal.replies;
  $("#replyCount").textContent = `답변 ${replies.length}개`;
  if (!replies.length) {
    list.innerHTML =
      '<p class="reply-empty">아직 답변이 없어요. 첫 번째 생각을 나눠주세요.</p>';
    return;
  }
  list.innerHTML = replies
    .map((reply) => {
      const date = new Date(reply.created_at).toLocaleString("ko-KR", {
        dateStyle: "short",
        timeStyle: "short",
      });
      return `<article class="reply-item">
      <p>${escapeHtml(reply.body)}</p>
      <small>익명 · ${escapeHtml(date)}</small>
    </article>`;
    })
    .join("");
}
function renderBalance(item) {
  if (!item) return;
  $("#balanceGame").hidden = item.caseType === "subjective";
  if (item.caseType === "subjective") return;
  const { a, b } = item.votes;
  const total = a + b;
  const angle = total ? ((b - a) / total) * 14 : 0;
  $("#scaleBeam").style.setProperty("--scale-angle", `${angle}deg`);
  $("#scaleBeam").style.transform = `translateX(-50%) rotate(${angle}deg)`;
  $(".scale-pan-a").style.transform = `translateX(-50%) rotate(${-angle}deg)`;
  $(".scale-pan-b").style.transform = `translateX(-50%) rotate(${-angle}deg)`;
  $("#countA").textContent = a;
  $("#countB").textContent = b;
  $("#balanceScale").setAttribute("aria-label", `A 선택 ${a}표, B 선택 ${b}표`);
  const ownChoice = state.userVotes[item.id];
  $("#voteA").classList.toggle("is-selected", ownChoice === "a");
  $("#voteB").classList.toggle("is-selected", ownChoice === "b");
  const voteLocked = Boolean(ownChoice);
  $("#voteA").disabled =
    state.modal.step !== "balance" || state.modal.submittingVote || voteLocked;
  $("#voteB").disabled =
    state.modal.step !== "balance" || state.modal.submittingVote || voteLocked;
  $("#voteSummary").textContent = total
    ? `A ${Math.round((a / total) * 100)}% · B ${Math.round((b / total) * 100)}% · ${total}표${voteLocked ? " · 투표 완료" : ""}`
    : "첫 투표를 기다리고 있어요.";
}

function releaseVoteHearts(choice) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const pan = $(`.scale-pan-${choice}`);
  if (!pan) return;
  const colors =
    choice === "a"
      ? ["#e85f91", "#f28bb0", "#d94f7e"]
      : ["#5c91d5", "#83b1ed", "#477fc4"];
  const drift = [-32, 19, -15, 33, -26, 12];
  for (let i = 0; i < 6; i += 1) {
    const heart = document.createElement("span");
    heart.className = "vote-heart-particle";
    heart.textContent = "♥";
    heart.setAttribute("aria-hidden", "true");
    heart.style.setProperty("--heart-color", colors[i % colors.length]);
    heart.style.setProperty("--heart-drift", `${drift[i]}px`);
    heart.style.setProperty("--heart-delay", `${i * 90}ms`);
    heart.style.setProperty("--heart-size", `${15 + (i % 3) * 4}px`);
    pan.append(heart);
    heart.addEventListener("animationend", () => heart.remove(), {
      once: true,
    });
  }
}
async function castVote(choice) {
  if (supabaseConnectionError) return;
  if (state.modal.step !== "balance" || state.modal.submittingVote) return;
  const item = getCase(state.modal.caseId);
  if (!item || state.userVotes[item.id]) return;
  releaseVoteHearts(choice);
  state.modal.submittingVote = true;
  const previousChoice = state.userVotes[item.id];
  const previousVotes = { ...item.votes };
  if (previousChoice)
    item.votes[previousChoice] = Math.max(0, item.votes[previousChoice] - 1);
  item.votes[choice] += 1;
  state.userVotes[item.id] = choice;
  storage.set(supabaseClient ? "lb-cloud-votes" : "lb-votes", state.userVotes);
  renderBalance(item);
  updateBoard();
  try {
    const totals = await repository.vote(item.id, choice);
    if (totals?.[item.id]) item.votes = totals[item.id];
    showToast(
      supabaseClient
        ? "선택을 반영했어요."
        : "선택을 이 브라우저에 저장했어요.",
    );
  } catch (error) {
    item.votes = previousVotes;
    if (previousChoice) state.userVotes[item.id] = previousChoice;
    else delete state.userVotes[item.id];
    storage.set(supabaseClient ? "lb-cloud-votes" : "lb-votes", state.userVotes);
    console.error("Vote failed:", error);
    showToast("투표를 저장하지 못했어요. 다시 시도해 주세요.");
  } finally {
    state.modal.submittingVote = false;
    renderBalance(item);
    updateBoard();
  }
}

async function submitReply(event) {
  event.preventDefault();
  if (supabaseConnectionError) {
    $("#replyStatus").textContent =
      "공유 데이터베이스 연결을 확인할 수 없어 답글을 저장하지 못했어요. 페이지를 새로고침해 주세요.";
    return;
  }
  if (state.modal.step !== "balance" || state.modal.submittingReply) return;
  const caseId = state.modal.caseId;
  const body = $("#replyInput").value.trim();
  const status = $("#replyStatus");
  if (!body) {
    status.textContent = "답변을 입력해 주세요.";
    $("#replyInput").focus();
    return;
  }
  if (body.length > 500) {
    status.textContent = "답변은 500자 이내로 적어주세요.";
    return;
  }
  state.modal.submittingReply = true;
  $("#replySubmit").disabled = true;
  status.textContent = "답변을 보내고 있어요…";
  try {
    const reply = await repository.createReply(caseId, body);
    if (state.modal.caseId !== caseId) return;
    state.modal.replies.push(reply);
    $("#replyInput").value = "";
    $("#replyCharCount").textContent = "0 / 500";
    status.textContent = supabaseClient
      ? "익명 답변이 등록됐어요."
      : "익명 답변을 이 브라우저에 저장했어요.";
    renderReplies();
  } catch (error) {
    console.error("Could not create reply:", error);
    status.textContent =
      "답변을 저장하지 못했어요. 연결 상태를 확인하고 다시 시도해 주세요.";
  } finally {
    state.modal.submittingReply = false;
    $("#replySubmit").disabled = false;
  }
}

function validateForm(values) {
  const fields = [
    ["title", "titleError", 100],
    ["description", "descriptionError", 200],
  ];
  if (values.caseType === "balance")
    fields.push(
      ["optionA", "optionAError", 60],
      ["optionB", "optionBError", 60],
    );
  else {
    $("#optionAError").textContent = "";
    $("#optionBError").textContent = "";
  }
  let valid = true;
  for (const [key, errorId, max] of fields) {
    const message = !values[key]
      ? "내용을 입력해 주세요."
      : values[key].length > max
        ? `${max}자 이내로 입력해 주세요.`
        : "";
    $(`#${errorId}`).textContent = message;
    if (message) valid = false;
  }
  if (values.optionA && values.optionB && values.optionA === values.optionB) {
    $("#optionBError").textContent = "두 선택지는 서로 다르게 적어주세요.";
    valid = false;
  }
  return valid;
}
function updateCharCounts() {
  const pairs = [
    ["newTitle", "titleCount", 100],
    ["newDescription", "descriptionCount", 200],
    ["newOptionA", "optionACount", 60],
    ["newOptionB", "optionBCount", 60],
  ];
  for (const [inputId, countId, limit] of pairs)
    $(`#${countId}`).textContent =
      `${$(`#${inputId}`).value.length} / ${limit}`;
}
function updateCaseType() {
  const subjective =
    $("input[name='case_type']:checked").value === "subjective";
  $("#optionFields").hidden = subjective;
}
function captureFormState() {
  state.form.values = {
    title: $("#newTitle").value,
    description: $("#newDescription").value,
    caseType: $("input[name='case_type']:checked").value,
    optionA: $("#newOptionA").value,
    optionB: $("#newOptionB").value,
  };
  updateCharCounts();
}
async function submitLetter(event) {
  event.preventDefault();
  if (state.form.submitting) return;
  if (appConfig.dataMode === "supabase" && !supabaseClient && !localOnly) {
    $("#formStatus").textContent = "DB\uC5D0 \uB2E4\uC2DC \uC5F0\uACB0\uD558\uACE0 \uC788\uC5B4\uC694...";
    try {
      supabaseConnectionError = null;
      await connectSupabaseIfConfigured();
    } catch (error) {
      useLocalMode(error);
    }
  }
  if (!supabaseReady) {
    $("#formStatus").textContent = "DB에 연결 중이에요. 잠시 후 다시 보내주세요.";
    return;
  }
  if (state.form.submitting) return;
  const values = {
    title: $("#newTitle").value.trim(),
    description: $("#newDescription").value.trim(),
    caseType: $("input[name='case_type']:checked").value,
    optionA: $("#newOptionA").value.trim(),
    optionB: $("#newOptionB").value.trim(),
  };
  state.form.values = values;
  if (!validateForm(values)) {
    $("#createForm").querySelector(":invalid")?.focus();
    return;
  }
  state.form.submitting = true;
  $("#submitLetter").disabled = true;
  $("#formStatus").textContent = "편지를 보내고 있어요…";
  try {
    const item = await repository.create(values);
    state.cases.unshift(item);
    renderCaseTimers();
    updateBoard();
    $("#createForm").reset();
    updateCaseType();
    state.form.values = {};
    for (const id of [
      "titleError",
      "descriptionError",
      "optionAError",
      "optionBError",
    ])
      $(`#${id}`).textContent = "";
    updateCharCounts();
    $("#formStatus").textContent = supabaseClient
      ? "익명 고민이 편지함에 도착했어요."
      : "이 브라우저에 고민을 저장했어요.";
    $("#letterBoard").scrollIntoView({ behavior: "smooth", block: "start" });
    showToast("고민 편지를 등록했어요.");
  } catch (error) {
    console.error("Could not create letter:", error);
    const errorCode = error?.status ?? error?.statusCode ?? error?.code;
    $("#formStatus").textContent =
      `\uB4F1\uB85D \uC2E4\uD328${errorCode ? ` (${errorCode})` : ""}: ` +
      `${error?.message || "\uC800\uC7A5 \uC11C\uBE44\uC2A4 \uC624\uB958"}`;
  } finally {
    state.form.submitting = false;
    $("#submitLetter").disabled = false;
  }
}

function bindEvents() {
  const showWritePage = (push = true) => {
    document.body.dataset.view = "write";
    if (push) history.pushState({ view: "write" }, "", "#write");
    window.scrollTo({ top: 0, behavior: "smooth" });
    setTimeout(() => $("#newTitle").focus({ preventScroll: true }), 180);
  };
  const showBoardPage = (replace = false) => {
    delete document.body.dataset.view;
    if (replace)
      history.replaceState(
        { view: "board" },
        "",
        location.pathname + location.search,
      );
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  const showArchivePage = (push = true) => {
    document.body.dataset.view = "archive";
    if (push) history.pushState({ view: "archive" }, "", "#archive");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  $("#heroCreate").addEventListener("click", () => showWritePage());
  $("#boardCreate").addEventListener("click", () => showWritePage());
  $("#openArchive").addEventListener("click", () => showArchivePage());
  $("#backToBoardFromArchive").addEventListener("click", () => {
    if (location.hash === "#archive") history.back();
    else showBoardPage(true);
  });
  $("#backToBoard").addEventListener("click", () => {
    if (location.hash === "#write") history.back();
    else showBoardPage(true);
  });
  window.addEventListener("popstate", () => {
    if (location.hash === "#write") showWritePage(false);
    else if (location.hash === "#archive") showArchivePage(false);
    else showBoardPage();
  });
  if (location.hash === "#write") showWritePage(false);
  else if (location.hash === "#archive") showArchivePage(false);
  $("#letterGrid").addEventListener("click", (event) => {
    const card = event.target.closest("[data-case-id]");
    if (!card) return;
    if (
      matchMedia("(hover: none)").matches &&
      !card.classList.contains("is-open")
    ) {
      card.classList.add("is-open");
      return;
    }
    openLetter(card.dataset.caseId);
  });
  $("#closeModal").addEventListener("click", () => $("#letterModal").close());
  $("#letterModal").addEventListener("click", (event) => {
    if (event.target === $("#letterModal")) $("#letterModal").close();
  });
  $("#letterModal").addEventListener("close", closeLetter);
  $("#voteA").addEventListener("click", () => castVote("a"));
  $("#voteB").addEventListener("click", () => castVote("b"));
  $("#createForm").addEventListener("submit", submitLetter);
  $$("#createForm input, #createForm textarea").forEach((input) =>
    input.addEventListener("input", captureFormState),
  );
  $$("#createForm input[name='case_type']").forEach((input) =>
    input.addEventListener("change", () => {
      updateCaseType();
      captureFormState();
    }),
  );
  $("#replyForm").addEventListener("submit", submitReply);
  $("#replyInput").addEventListener("input", () => {
    $("#replyCharCount").textContent = `${$("#replyInput").value.length} / 500`;
  });
}

async function init() {
  // Bind navigation before waiting on Supabase so the write page opens even
  // when a third-party script or the database connection is slow.
  bindEvents();
  try {
    await connectSupabaseIfConfigured();
  } catch (error) {
    useLocalMode(error);
  }
  const letterGrid = $("#letterGrid");
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    letterGrid.classList.add("is-arranged");
  } else {
    const boardObserver = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        letterGrid.classList.add("is-arranged");
        boardObserver.disconnect();
      },
      { threshold: 0.12 },
    );
    boardObserver.observe($("#letterBoard"));
  }
  setModalStep("closed");
  updateCaseType();
  updateCharCounts();
  updateBoard();
  if (!supabaseClient) {
    const [cases, results] = await Promise.all([
      repository.list(),
      repository.listOwnResults(),
    ]);
    state.cases = cases;
    state.results = results;
    updateBoard();
    startExpiryTimers();
    $("#boardStatus").textContent = localOnly
      ? "공유 DB를 사용할 수 없어 고민과 답변은 이 브라우저에만 저장됩니다."
      : "고민과 익명 답변은 이 브라우저에 저장됩니다.";
    return;
  }
  $("#boardStatus").textContent = "Supabase에서 편지를 불러오고 있어요…";
  try {
    const casesPromise = repository.list();
    const resultsPromise = repository.listOwnResults();
    state.cases = await casesPromise;
    updateBoard();
    startExpiryTimers();
    try {
      state.results = await resultsPromise;
    } catch (archiveError) {
      console.warn("Could not load archived concerns:", archiveError);
    }
    $("#boardStatus").textContent = localOnly
      ? "공유 DB를 사용할 수 없어 고민과 답변은 이 브라우저에만 저장됩니다."
      : "공유된 고민 편지예요. 투표와 주관식 답변은 모든 방문자에게 반영됩니다.";
  } catch (error) {
    useLocalMode(error);
    try {
      const [cases, results] = await Promise.all([
        repository.list(),
        repository.listOwnResults(),
      ]);
      state.cases = cases;
      state.results = results;
      updateBoard();
      startExpiryTimers();
      $("#boardStatus").textContent =
        "공유 DB를 사용할 수 없어 고민과 답변은 이 브라우저에만 저장됩니다.";
    } catch (localError) {
      console.error("Could not load browser-saved letters:", localError);
      $("#boardStatus").textContent =
        "편지를 불러오지 못했어요. 브라우저 저장 공간을 확인해 주세요.";
    }
  }
}

init();
