const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const storage = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
    catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
  },
};
const appConfig = window.APP_CONFIG ?? {};
const config = appConfig.supabase;
const SEOUL_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
function nextSeoulMidnight(timestamp = Date.now()) {
  const seoulTime = timestamp + SEOUL_OFFSET_MS;
  return Math.floor(seoulTime / DAY_MS) * DAY_MS + DAY_MS - SEOUL_OFFSET_MS;
}
function postExpiry(post) {
  const createdAt = Date.parse(post.created_at);
  const savedExpiry = Date.parse(post.expires_at);
  return Number.isFinite(createdAt) ? nextSeoulMidnight(createdAt) : Number.isFinite(savedExpiry) ? savedExpiry : Infinity;
}
let supabase = null;
async function connectSupabaseIfConfigured() {
  const ready = appConfig.dataMode === "supabase" && config?.url && config?.publishableKey &&
    !config.url.includes("YOUR_PROJECT") && !config.publishableKey.includes("YOUR_");
  if (!ready) return;

  if (!window.supabase?.createClient) {
    await new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2";
      script.onload = resolve;
      script.onerror = () => reject(new Error("Supabase 라이브러리를 불러오지 못했어요."));
      document.head.append(script);
    });
  }
  supabase = window.supabase.createClient(config.url, config.publishableKey);
}
const voterId = (() => {
  let id = storage.get("lb-voter-id", "");
  if (!id) {
    id = crypto.randomUUID
      ? crypto.randomUUID()
      : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => {
          const r = Math.random() * 16 | 0;
          return (c === "x" ? r : (r & 3 | 8)).toString(16);
        });
    storage.set("lb-voter-id", id);
  }
  return id;
})();

// UI state is separated by the interaction it controls.
const state = {
  cases: [],
  results: [],
  deadline: { interval: 0, refreshing: false, serverOffsetMs: 0, syncInterval: 0 },
  hero: { collapsed: false, framePending: false },
  modal: { caseId: null, step: "closed", timer: 0, refreshTimer: 0, submittingVote: false },
  form: { submitting: false, values: {} },
  userVotes: storage.get(supabase ? "lb-cloud-votes" : "lb-votes", {}),
};

function seedCases() {
  return window.SEED_CASES.map((seed, index) => ({
    id: `demo-${index + 1}`,
    title: seed.title,
    description: seed.description,
    optionA: seed.optionA,
    optionB: seed.optionB,
    createdAt: new Date(Date.now() - index * 86400000).toISOString(),
    votes: { a: 0, b: 0 },
    source: "seed",
  }));
}

class CaseRepository {
  async voteTotals() {
    if (!supabase) return {};
    const { data, error } = await supabase.rpc("get_balance_vote_totals");
    if (error) throw error;
    return Object.fromEntries((data || []).map(row => [row.case_id, {
      a: Number(row.a_votes) || 0,
      b: Number(row.b_votes) || 0,
    }]));
  }

  async list() {
    const seeds = seedCases();
    const now = Date.now() + state.deadline.serverOffsetMs;
    if (!supabase) {
      const posts = storage.get("lb-posts", []);
      return [
        ...(Array.isArray(posts) ? posts : []).filter(post => !post.expires_at || postExpiry(post) > now).map(post => ({
          id: post.id,
          title: post.title,
          description: post.body ?? post.description,
          optionA: post.a ?? post.optionA,
          optionB: post.b ?? post.optionB,
          createdAt: post.created_at ?? new Date().toISOString(),
          expiresAt: Number.isFinite(postExpiry(post)) ? new Date(postExpiry(post)).toISOString() : null,
          votes: {
            a: state.userVotes[post.id] === "a" ? 1 : 0,
            b: state.userVotes[post.id] === "b" ? 1 : 0,
          },
          source: "local",
        })),
        ...seeds.map(item => ({
          ...item,
          votes: { a: state.userVotes[item.id] === "a" ? 1 : 0, b: state.userVotes[item.id] === "b" ? 1 : 0 },
        })),
      ];
    }

    const [{ data: rows, error: casesError }, { data: totals, error: votesError }] = await Promise.all([
      supabase.from("balance_cases")
        .select("id,title,body,choice_a,choice_b,created_at")
        .order("created_at", { ascending: false })
        .limit(100),
      supabase.rpc("get_balance_vote_totals"),
    ]);
    if (casesError) throw casesError;
    if (votesError) throw votesError;
    const totalsById = Object.fromEntries((totals || []).map(row => [row.case_id, row]));
    const sharedCases = (rows || []).map(row => ({
      id: row.id,
      title: row.title,
      description: row.body,
      optionA: row.choice_a,
      optionB: row.choice_b,
      createdAt: row.created_at,
      expiresAt: new Date(nextSeoulMidnight(Date.parse(row.created_at))).toISOString(),
      votes: {
        a: Number(totalsById[row.id]?.a_votes) || 0,
        b: Number(totalsById[row.id]?.b_votes) || 0,
      },
      source: "remote",
    }));
    return sharedCases.filter(item => Date.parse(item.expiresAt) > now);
  }

  async listOwnResults() {
    const now = Date.now() + state.deadline.serverOffsetMs;
    if (supabase) {
      const [{ data: rows, error }, totals] = await Promise.all([
        supabase.from("balance_cases")
          .select("id,title,body,choice_a,choice_b,created_at")
          .order("created_at", { ascending: false })
          .limit(1000),
        this.voteTotals(),
      ]);
      if (error) throw error;
      return (rows || []).map(row => ({
        id: row.id,
        title: row.title,
        optionA: row.choice_a,
        optionB: row.choice_b,
        votes: totals[row.id] || { a: 0, b: 0 },
        expiredAt: new Date(nextSeoulMidnight(Date.parse(row.created_at))).toISOString(),
      })).filter(result => Date.parse(result.expiredAt) <= now);
    }
    const posts = storage.get("lb-posts", []);
    return (Array.isArray(posts) ? posts : [])
      .filter(post => post.owner_id === voterId && post.expires_at && postExpiry(post) <= now)
      .map(post => ({
        id: post.id,
        title: post.title,
        optionA: post.a ?? post.optionA,
        optionB: post.b ?? post.optionB,
        votes: {
          a: state.userVotes[post.id] === "a" ? 1 : 0,
          b: state.userVotes[post.id] === "b" ? 1 : 0,
        },
        expiredAt: new Date(postExpiry(post)).toISOString(),
      }));
  }

  async create(values) {
    if (!supabase) {
      const createdAt = new Date();
      const post = {
        id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        title: values.title,
        body: values.description,
        a: values.optionA,
        b: values.optionB,
        owner_id: voterId,
        created_at: createdAt.toISOString(),
        expires_at: new Date(nextSeoulMidnight(createdAt.getTime())).toISOString(),
      };
      const posts = storage.get("lb-posts", []);
      storage.set("lb-posts", [post, ...(Array.isArray(posts) ? posts : [])]);
      return { ...post, description: post.body, optionA: post.a, optionB: post.b, createdAt: post.created_at, expiresAt: post.expires_at, votes: { a: 0, b: 0 }, source: "local" };
    }
    const { data, error } = await supabase.from("balance_cases").insert({
      title: values.title,
      body: values.description,
      choice_a: values.optionA,
      choice_b: values.optionB,
    }).select("id,title,body,choice_a,choice_b,created_at").single();
    if (error) throw error;
    return {
      id: data.id,
      title: data.title,
      description: data.body,
      optionA: data.choice_a,
      optionB: data.choice_b,
      createdAt: data.created_at,
      expiresAt: new Date(nextSeoulMidnight(Date.parse(data.created_at))).toISOString(),
      votes: { a: 0, b: 0 },
      source: "remote",
    };
  }

  async vote(caseId, choice) {
    if (!supabase) return;
    const { error } = await supabase.rpc("cast_balance_vote", {
      p_case_id: caseId,
      p_choice: choice,
      p_voter_id: voterId,
    });
    if (error) throw error;
    return this.voteTotals();
  }
}
const repository = new CaseRepository();

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}
function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("is-visible");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove("is-visible"), 2400);
}
function getCase(id) { return state.cases.find(item => item.id === id); }

function updateBoard() {
  const grid = $("#letterGrid");
  $("#caseCount").textContent = `편지 ${state.cases.length}개`;
  if (!state.cases.length) {
    grid.innerHTML = '<p class="empty-state">아직 도착한 편지가 없어요. 첫 고민을 보내주세요.</p>';
  } else {
    grid.innerHTML = state.cases.map(item => `
      <button class="letter-card" type="button" data-case-id="${escapeHtml(item.id)}" aria-label="고민 편지 열기: ${escapeHtml(item.title)}">
        <span class="speech-bubble">${escapeHtml(item.title)}</span>
        <span class="card-envelope" aria-hidden="true">
          <img class="card-envelope-state card-envelope-closed" src="assets/latter_close.svg" alt="">
          <img class="card-envelope-state card-envelope-open" src="assets/latter_open.svg" alt="">
        </span>
        <span class="letter-card-caption">밸런스 게임 · ${item.votes.a + item.votes.b}표</span>
      </button>`).join("");
    const cards = Array.from(grid.querySelectorAll(".letter-card"));
    for (let i = 0; i < cards.length; i += 4) {
      const row = document.createElement("div");
      row.className = "letter-row";
      if (i + 4 < cards.length) row.classList.add("has-tape");
      grid.insertBefore(row, cards[i]);
      cards.slice(i, i + 4).forEach(card => row.append(card));
    }
  }
  renderResultArchive();
  renderBoardCountdown();
}

function renderResultArchive() {
  const archive = $("#resultArchive");
  const resultList = $("#resultList");
  archive.hidden = state.results.length === 0;
  resultList.innerHTML = state.results.map(result => {
    const total = result.votes.a + result.votes.b;
    const percentA = total ? Math.round(result.votes.a / total * 100) : 0;
    const percentB = total ? 100 - percentA : 0;
    return `<article class="result-card">
      <h4>${escapeHtml(result.title)}</h4>
      <div class="result-options">
        <p><span>A</span> ${escapeHtml(result.optionA)} <strong>${result.votes.a}표 · ${percentA}%</strong></p>
        <p><span>B</span> ${escapeHtml(result.optionB)} <strong>${result.votes.b}표 · ${percentB}%</strong></p>
      </div>
      <small>${total ? `총 ${total}표로 마감했어요.` : "투표 없이 마감했어요."}</small>
    </article>`;
  }).join("");
}

function renderBoardCountdown(now = Date.now()) {
  const timer = $("#boardCountdown");
  const seoulNow = now + state.deadline.serverOffsetMs;
  const nextDeadline = nextSeoulMidnight(seoulNow);
  const remaining = nextDeadline - seoulNow;
  const hours = Math.floor(remaining / 3600000);
  const minutes = Math.floor((remaining % 3600000) / 60000);
  const seconds = Math.floor((remaining % 60000) / 1000);
  timer.textContent = `${String(hours).padStart(2, "0")} : ${String(minutes).padStart(2, "0")} : ${String(seconds).padStart(2, "0")}`;
  timer.dateTime = new Date(nextDeadline).toISOString();
}

async function syncSeoulTime() {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch("https://worldtime.timezone.io/api/timezone/Asia/Seoul", {
      cache: "no-store", signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Time API returned ${response.status}`);
    const data = await response.json();
    const receivedAt = Date.now();
    const serverTime = Number(data.unixtime) * 1000;
    if (!Number.isFinite(serverTime)) throw new Error("Time API returned invalid time data");
    state.deadline.serverOffsetMs = serverTime - (startedAt + receivedAt) / 2;
    renderBoardCountdown();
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
    const [cases, results] = await Promise.all([repository.list(), repository.listOwnResults()]);
    state.cases = cases;
    state.results = results;
    if (state.modal.caseId && !getCase(state.modal.caseId) && $("#letterModal").open) $("#letterModal").close();
    updateBoard();
    showToast("24시간이 지나 고민 편지가 마감됐어요.");
  } finally {
    state.deadline.refreshing = false;
  }
}

function startBoardCountdown() {
  clearInterval(state.deadline.interval);
  clearInterval(state.deadline.syncInterval);
  syncSeoulTime();
  state.deadline.syncInterval = window.setInterval(syncSeoulTime, 15 * 60 * 1000);
  state.deadline.interval = window.setInterval(() => {
    const nearest = state.cases
      .filter(item => item.expiresAt)
      .map(item => Date.parse(item.expiresAt))
      .filter(Number.isFinite)
      .sort((a, b) => a - b)[0];
    if (nearest && nearest <= Date.now() + state.deadline.serverOffsetMs) refreshAfterDeadline();
    renderBoardCountdown();
  }, 1000);
}

function setModalStep(step) {
  state.modal.step = step;
  $("#modalStage").dataset.step = step;
  $("#letterPaper").inert = step === "unfolding" || step === "closed";
  $("#balanceGame").inert = step !== "balance";
  $("#balanceGame").setAttribute("aria-hidden", String(step !== "balance"));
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
  $("#modalLabel").textContent = item.source === "seed" ? "오늘의 고민 편지" : "익명의 고민 편지";
  $("#modalTitle").textContent = item.title;
  $("#modalDescription").textContent = item.description;
  $("#modalOptionA").textContent = item.optionA;
  $("#modalOptionB").textContent = item.optionB;
  setModalStep("closed");
  $("#letterModal").showModal();
  requestAnimationFrame(() => {
    if ($("#letterModal").open && state.modal.caseId === id) setModalStep("unfolding");
  });
  if (supabase) {
    state.modal.refreshTimer = window.setInterval(async () => {
      if (state.modal.caseId !== id || state.modal.step !== "balance" || state.modal.submittingVote) return;
      try {
        const totals = await repository.voteTotals();
        const current = getCase(id);
        if (!current || state.modal.caseId !== id) return;
        current.votes = totals[id] || { a: 0, b: 0 };
        renderBalance(current);
        updateBoard();
      } catch (error) {
        console.warn("Could not refresh vote totals:", error);
      }
    }, 6000);
  }
  const delay = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 620;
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
  setModalStep("closed");
}
function renderBalance(item) {
  if (!item) return;
  const { a, b } = item.votes;
  const total = a + b;
  const angle = total ? ((b - a) / total) * 14 : 0;
  $("#scaleBeam").style.setProperty("--scale-angle", `${angle}deg`);
  $("#scaleBeam").style.transform = `rotate(${angle}deg)`;
  $("#countA").textContent = a;
  $("#countB").textContent = b;
  $("#balanceScale").setAttribute("aria-label", `A 선택 ${a}표, B 선택 ${b}표`);
  const ownChoice = state.userVotes[item.id];
  $("#voteA").classList.toggle("is-selected", ownChoice === "a");
  $("#voteB").classList.toggle("is-selected", ownChoice === "b");
  $("#voteA").disabled = state.modal.step !== "balance" || state.modal.submittingVote;
  $("#voteB").disabled = state.modal.step !== "balance" || state.modal.submittingVote;
  $("#voteSummary").textContent = total
    ? `A ${Math.round(a / total * 100)}% · B ${Math.round(b / total * 100)}% · ${total}표`
    : "첫 투표를 기다리고 있어요.";
}

function releaseVoteHearts(choice) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const pan = $(`.scale-pan-${choice}`);
  if (!pan) return;
  const colors = choice === "a"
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
    heart.addEventListener("animationend", () => heart.remove(), { once: true });
  }
}
async function castVote(choice) {
  if (state.modal.step !== "balance" || state.modal.submittingVote) return;
  const item = getCase(state.modal.caseId);
  if (!item) return;
  releaseVoteHearts(choice);
  state.modal.submittingVote = true;
  const previousChoice = state.userVotes[item.id];
  const previousVotes = { ...item.votes };
  if (previousChoice) item.votes[previousChoice] = Math.max(0, item.votes[previousChoice] - 1);
  item.votes[choice] += 1;
  state.userVotes[item.id] = choice;
  storage.set(supabase ? "lb-cloud-votes" : "lb-votes", state.userVotes);
  renderBalance(item);
  updateBoard();
  try {
    const totals = await repository.vote(item.id, choice);
    if (totals?.[item.id]) item.votes = totals[item.id];
    showToast("선택을 반영했어요.");
  } catch (error) {
    item.votes = previousVotes;
    if (previousChoice) state.userVotes[item.id] = previousChoice;
    else delete state.userVotes[item.id];
    storage.set(supabase ? "lb-cloud-votes" : "lb-votes", state.userVotes);
    console.error("Vote failed:", error);
    showToast("투표를 저장하지 못했어요. 다시 시도해 주세요.");
  } finally {
    state.modal.submittingVote = false;
    renderBalance(item);
    updateBoard();
  }
}

function attachHeroScroll() {
  const hero = $("#shrinkHero");
  let fullHeight = hero.scrollHeight;
  const collapseDistance = () => Math.max(220, window.innerHeight * 0.48);
  const update = () => {
    state.hero.framePending = false;
    const progress = Math.min(1, Math.max(0, window.scrollY / collapseDistance()));
    hero.style.maxHeight = `${fullHeight * (1 - progress)}px`;
    hero.style.opacity = String(1 - progress);
    const shouldCollapse = progress >= 0.98;
    if (shouldCollapse === state.hero.collapsed) return;
    state.hero.collapsed = shouldCollapse;
    hero.setAttribute("aria-hidden", String(shouldCollapse));
    hero.inert = shouldCollapse;
  };
  const scheduleUpdate = () => {
    if (state.hero.framePending) return;
    state.hero.framePending = true;
    requestAnimationFrame(update);
  };
  window.addEventListener("scroll", () => {
    scheduleUpdate();
  }, { passive: true });
  window.addEventListener("resize", () => {
    fullHeight = hero.scrollHeight;
    scheduleUpdate();
  }, { passive: true });
  update();
}

function validateForm(values) {
  const fields = [
    ["title", "titleError", 100],
    ["description", "descriptionError", 200],
    ["optionA", "optionAError", 60],
    ["optionB", "optionBError", 60],
  ];
  let valid = true;
  for (const [key, errorId, max] of fields) {
    const message = !values[key] ? "내용을 입력해 주세요." : values[key].length > max ? `${max}자 이내로 입력해 주세요.` : "";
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
  const pairs = [["newTitle", "titleCount", 100], ["newDescription", "descriptionCount", 200], ["newOptionA", "optionACount", 60], ["newOptionB", "optionBCount", 60]];
  for (const [inputId, countId, limit] of pairs) $(`#${countId}`).textContent = `${$(`#${inputId}`).value.length} / ${limit}`;
}
function captureFormState() {
  state.form.values = {
    title: $("#newTitle").value,
    description: $("#newDescription").value,
    optionA: $("#newOptionA").value,
    optionB: $("#newOptionB").value,
  };
  updateCharCounts();
}
async function submitLetter(event) {
  event.preventDefault();
  if (state.form.submitting) return;
  const values = {
    title: $("#newTitle").value.trim(),
    description: $("#newDescription").value.trim(),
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
    renderBoardCountdown();
    updateBoard();
    $("#createForm").reset();
    state.form.values = {};
    for (const id of ["titleError", "descriptionError", "optionAError", "optionBError"]) $(`#${id}`).textContent = "";
    updateCharCounts();
    $("#formStatus").textContent = supabase ? "익명 고민이 편지함에 도착했어요." : "이 브라우저에 고민을 저장했어요.";
    $("#letterBoard").scrollIntoView({ behavior: "smooth", block: "start" });
    showToast("고민 편지를 등록했어요.");
  } catch (error) {
    console.error("Could not create letter:", error);
    $("#formStatus").textContent = "등록하지 못했어요. 연결 상태를 확인하고 다시 시도해 주세요.";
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
    if (replace) history.replaceState({ view: "board" }, "", location.pathname + location.search);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  $("#heroCreate").addEventListener("click", () => showWritePage());
  $("#boardCreate").addEventListener("click", () => showWritePage());
  $("#backToBoard").addEventListener("click", () => {
    if (location.hash === "#write") history.back();
    else showBoardPage(true);
  });
  window.addEventListener("popstate", () => {
    if (location.hash === "#write") showWritePage(false);
    else showBoardPage();
  });
  if (location.hash === "#write") showWritePage(false);
  $("#letterGrid").addEventListener("click", event => {
    const card = event.target.closest("[data-case-id]");
    if (!card) return;
    if (matchMedia("(hover: none)").matches && !card.classList.contains("is-open")) {
      card.classList.add("is-open");
      return;
    }
    openLetter(card.dataset.caseId);
  });
  $("#closeModal").addEventListener("click", () => $("#letterModal").close());
  $("#letterModal").addEventListener("click", event => {
    if (event.target === $("#letterModal")) $("#letterModal").close();
  });
  $("#letterModal").addEventListener("close", closeLetter);
  $("#voteA").addEventListener("click", () => castVote("a"));
  $("#voteB").addEventListener("click", () => castVote("b"));
  $("#createForm").addEventListener("submit", submitLetter);
  $$("#createForm input, #createForm textarea").forEach(input => input.addEventListener("input", captureFormState));
}

async function init() {
  try {
    await connectSupabaseIfConfigured();
  } catch (error) {
    console.error("Could not connect to Supabase:", error);
  }
  bindEvents();
  setModalStep("closed");
  attachHeroScroll();
  updateCharCounts();
  state.cases = seedCases();
  updateBoard();
  if (!supabase) {
    const [cases, results] = await Promise.all([repository.list(), repository.listOwnResults()]);
    state.cases = cases;
    state.results = results;
    updateBoard();
    startBoardCountdown();
    $("#boardStatus").textContent = "예시 고민 10개예요. 지금 작성하는 고민과 투표는 이 브라우저에 저장됩니다.";
    return;
  }
  $("#boardStatus").textContent = "Supabase에서 편지를 불러오고 있어요…";
  try {
    [state.cases, state.results] = await Promise.all([repository.list(), repository.listOwnResults()]);
    updateBoard();
    startBoardCountdown();
    $("#boardStatus").textContent = "공유된 고민 편지예요. 선택하면 모든 방문자의 투표에 반영됩니다.";
  } catch (error) {
    console.error("Could not load letters:", error);
    $("#boardStatus").textContent = "편지를 불러오지 못했어요. Supabase 설정과 테이블 권한을 확인해 주세요.";
  }
}

init();
