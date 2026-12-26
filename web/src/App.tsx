import React, { useEffect, useRef, useState } from 'react';
import {
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  MapPin,
  Mic,
  MicOff,
  Package,
  Plus,
  Send,
  ShieldAlert,
  ShoppingBag,
  Sparkles,
  Store,
  Trash2,
  User,
  Users,
  Volume2,
  VolumeX
} from 'lucide-react';

interface UserProfile {
  id: string;
  email: string;
  name: string;
  city: string;
  address: string;
  diet: 'veg' | 'jain' | 'eggetarian' | 'nonveg';
  allergens: string[];
  budget: number;
}

interface ToolTrace {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  summary: string;
  result?: unknown;
  duration_ms: number;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  traces?: ToolTrace[];
}

interface CartItem {
  dish_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  unit_price: number;
  quantity: number;
  line_total: number;
}

interface CartView {
  empty: boolean;
  restaurant: {
    id: string;
    name: string;
    city: string;
    cuisine: string;
    is_open: boolean;
    travel_minutes: number;
  } | null;
  items: CartItem[];
  item_count: number;
  total: number;
  estimated_eta_minutes: number;
  requires_high_value_reconfirm: boolean;
  exceeds_user_budget: boolean;
}

interface OrderState {
  order_id: string;
  restaurant_name: string;
  status: 'PLACED' | 'ACCEPTED' | 'PREPARING' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'CANCELLED';
  total: number;
  delivery_address: string;
  eta_minutes: number;
  eta_remaining_minutes: number;
  items: CartItem[];
  timeline: Array<{ status: string; note: string; timestamp: string }>;
}

interface RestaurantCard {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  rating: number;
  open_hours: string;
  is_open: boolean;
  estimated_eta_minutes: number;
  sample_safe_dishes: Array<{ id: string; name: string; price: number }>;
}

interface MenuDish {
  id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  estimated_eta_minutes: number;
  rating: number;
  safe_for_user: boolean;
  blocked_reasons: string[];
}

interface AppContextData {
  cities: string[];
  city_weather: { city: string; summary: string; suggestion: string };
  time_of_day: { slot: string; suggestion: string };
  preferences: {
    past_orders_count: number;
    usual_dishes: Array<{ dish_id: string; name: string; restaurant_name: string; price: number }>;
  };
  llm: { provider: string; model: string };
}

interface GroupOrderData {
  code: string;
  city: string;
  status: string;
  restaurant: { id: string; name: string; cuisine: string; city: string; is_open: boolean } | null;
  items: Array<{ added_by: string; dish_id: string; dish_name: string; price: number; quantity: number }>;
  total: number;
}

const ALL_ALLERGENS = ['peanut', 'tree_nut', 'dairy', 'gluten', 'soy', 'egg', 'shellfish'];
const ORDER_STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;

function renderFormattedText(text: string) {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, i) =>
    part.startsWith('**') && part.endsWith('**') ? <strong key={i}>{part.slice(2, -2)}</strong> : part
  );
}

export default function App() {
  const [token, setToken] = useState<string>(() => localStorage.getItem('twiggy_token') || '');
  const [user, setUser] = useState<UserProfile | null>(null);
  const [contextData, setContextData] = useState<AppContextData | null>(null);
  const [activeTab, setActiveTab] = useState<'chat' | 'browse'>('chat');

  // Chat state
  const [sessionId, setSessionId] = useState<string>('');
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: 'welcome',
      role: 'assistant',
      content:
        'Hi! I am **Twiggy Genie** — your MCP-powered food assistant. Tell me what you feel like eating (English or Hinglish), and I will filter strictly by your diet, allergens, budget, and ETA before asking for your confirmation.'
    }
  ]);
  const [chatInput, setChatInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [liveTraces, setLiveTraces] = useState<ToolTrace[]>([]);
  const [expandedTrace, setExpandedTrace] = useState<string | null>(null);
  const [voiceEnabled, setVoiceEnabled] = useState(false);
  const [listening, setListening] = useState(false);

  // Cart & order state
  const [cart, setCart] = useState<CartView | null>(null);
  const [activeOrder, setActiveOrder] = useState<OrderState | null>(null);
  const [previewConfirm, setPreviewConfirm] = useState<{
    confirmation_id: string;
    total: number;
    requires_high_value_reconfirm: boolean;
    high_value_step: number;
  } | null>(null);

  // Browse state
  const [restaurants, setRestaurants] = useState<RestaurantCard[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [cuisineFilter, setCuisineFilter] = useState('');
  const [selectedRest, setSelectedRest] = useState<{
    restaurant: RestaurantCard & { travel_minutes: number };
    dishes: MenuDish[];
  } | null>(null);

  // Modals & Group order
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authName, setAuthName] = useState('');
  const [authError, setAuthError] = useState('');

  const [showGroupModal, setShowGroupModal] = useState(false);
  const [groupOrder, setGroupOrder] = useState<GroupOrderData | null>(null);
  const [groupJoinCode, setGroupJoinCode] = useState(() => new URLSearchParams(window.location.search).get('group') || '');
  const [groupFriendName, setGroupFriendName] = useState('Friend');
  const [groupDishId, setGroupDishId] = useState('D0001');

  const [notice, setNotice] = useState<string | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const lastTrackedStatusRef = useRef<string>('');
  const recognitionRef = useRef<unknown>(null);

  async function apiFetch<T>(url: string, opts: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(opts.headers as Record<string, string> | undefined)
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(url, { ...opts, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error((data as { message?: string }).message || `HTTP ${res.status}`);
    }
    return data as T;
  }

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, liveTraces]);

  // Auto-load user or prompt auth
  useEffect(() => {
    if (!token) {
      setShowAuthModal(true);
      return;
    }
    (async () => {
      try {
        const me = await apiFetch<{ user: UserProfile }>('/api/auth/me');
        setUser(me.user);
        await refreshWorkspaceData();
      } catch {
        localStorage.removeItem('twiggy_token');
        setToken('');
        setShowAuthModal(true);
      }
    })();
  }, [token]);

  // Load shared group link automatically if ?group=CODE is in URL
  useEffect(() => {
    if (groupJoinCode) {
      setShowGroupModal(true);
      fetch(`/api/group-orders/${encodeURIComponent(groupJoinCode)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d && setGroupOrder(d))
        .catch(() => {});
    }
  }, []);

  // SSE live order updates pushed into tracker AND Genie chat (G3)
  useEffect(() => {
    if (!activeOrder || !token) return;
    if (activeOrder.status === 'DELIVERED' || activeOrder.status === 'CANCELLED') return;

    const es = new EventSource(`/api/orders/${activeOrder.order_id}/stream?token=${encodeURIComponent(token)}`);
    es.addEventListener('order_update', (evt) => {
      try {
        const next = JSON.parse((evt as MessageEvent).data) as OrderState;
        setActiveOrder(next);
        if (lastTrackedStatusRef.current && lastTrackedStatusRef.current !== next.status) {
          setMessages((prev) => [
            ...prev,
            {
              id: `sse_${Date.now()}`,
              role: 'system',
              content: `Live Order Update (${next.order_id}): Status is now **${next.status}** — ${next.timeline[next.timeline.length - 1]?.note || ''}`
            }
          ]);
        }
        lastTrackedStatusRef.current = next.status;
        if (next.status === 'DELIVERED' || next.status === 'CANCELLED') {
          es.close();
        }
      } catch {
        // ignore parse errors
      }
    });

    return () => es.close();
  }, [activeOrder?.order_id, activeOrder?.status, token]);

  async function refreshWorkspaceData() {
    if (!token) return;
    const [ctx, c, restRes, ordRes] = await Promise.all([
      apiFetch<AppContextData>('/api/context'),
      apiFetch<CartView>('/api/cart'),
      apiFetch<{ restaurants: RestaurantCard[] }>('/api/restaurants?limit=24'),
      apiFetch<{ orders: OrderState[] }>('/api/orders')
    ]);
    setContextData(ctx);
    setCart(c);
    setRestaurants(restRes.restaurants);
    if (ordRes.orders.length > 0) {
      setActiveOrder(ordRes.orders[0]);
      lastTrackedStatusRef.current = ordRes.orders[0].status;
    }
  }

  async function handleDemoLogin(email: string) {
    setAuthError('');
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'Twiggy@123' })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || 'Login failed');
      localStorage.setItem('twiggy_token', data.token);
      setToken(data.token);
      setUser(data.user);
      setShowAuthModal(false);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Login failed');
    }
  }

  async function handleAuthSubmit(e: React.FormEvent) {
    e.preventDefault();
    setAuthError('');
    try {
      const endpoint = authMode === 'login' ? '/api/auth/login' : '/api/auth/register';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: authEmail,
          password: authPassword,
          name: authName || undefined
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || 'Authentication failed');
      localStorage.setItem('twiggy_token', data.token);
      setToken(data.token);
      setUser(data.user);
      setShowAuthModal(false);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Auth error');
    }
  }

  async function saveProfile(patch: Partial<UserProfile>) {
    try {
      const res = await apiFetch<{ user: UserProfile }>('/api/profile', {
        method: 'PATCH',
        body: JSON.stringify(patch)
      });
      setUser(res.user);
      setNotice('Profile updated');
      setTimeout(() => setNotice(null), 2000);
      await refreshWorkspaceData();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Failed to update profile');
    }
  }

  function speakText(text: string) {
    if (!voiceEnabled || !('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text.replace(/\*\*/g, ''));
    utter.lang = 'en-IN';
    window.speechSynthesis.speak(utter);
  }

  function toggleVoiceMic() {
    const Win = window as unknown as {
      SpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        onresult: (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
        onend: () => void;
        start: () => void;
        stop: () => void;
      };
      webkitSpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        onresult: (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
        onend: () => void;
        start: () => void;
        stop: () => void;
      };
    };
    const Rec = Win.SpeechRecognition || Win.webkitSpeechRecognition;
    if (!Rec) {
      setNotice('Browser SpeechRecognition is unavailable here; type or use Chrome/Edge.');
      return;
    }
    if (listening && recognitionRef.current) {
      (recognitionRef.current as { stop: () => void }).stop();
      setListening(false);
      return;
    }
    const rec = new Rec();
    rec.lang = 'en-IN';
    rec.interimResults = false;
    rec.onresult = (evt) => {
      const transcript = evt.results[0]?.[0]?.transcript || '';
      if (transcript) {
        setChatInput(transcript);
        void sendMessage(transcript);
      }
    };
    rec.onend = () => setListening(false);
    recognitionRef.current = rec;
    setListening(true);
    rec.start();
  }

  async function sendMessage(overrideText?: string) {
    const text = (overrideText ?? chatInput).trim();
    if (!text || streaming || !token) return;

    setChatInput('');
    setStreaming(true);
    setLiveTraces([]);
    const userMsgId = `u_${Date.now()}`;
    const assistantMsgId = `a_${Date.now()}`;

    setMessages((prev) => [
      ...prev,
      { id: userMsgId, role: 'user', content: text },
      { id: assistantMsgId, role: 'assistant', content: '', traces: [] }
    ]);

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ message: text, session_id: sessionId || undefined, stream: true })
      });

      if (!res.ok || !res.body) {
        throw new Error(`Chat failed (${res.status})`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let currentEvent = 'message';
      let accumulatedText = '';
      const tracesAcc: ToolTrace[] = [];

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const rawLine of lines) {
          const line = rawLine.trimEnd();
          if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            const payload = JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
            if (currentEvent === 'tool_end') {
              tracesAcc.push(payload as unknown as ToolTrace);
              setLiveTraces([...tracesAcc]);
            } else if (currentEvent === 'token') {
              accumulatedText += String(payload.chunk || '');
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsgId ? { ...m, content: accumulatedText, traces: [...tracesAcc] } : m
                )
              );
            } else if (currentEvent === 'done') {
              const doneData = payload as {
                session_id: string;
                reply: string;
                tool_traces: ToolTrace[];
                cart: CartView;
                placed_order?: OrderState;
              };
              setSessionId(doneData.session_id);
              setCart(doneData.cart);
              if (doneData.placed_order) {
                setActiveOrder(doneData.placed_order);
                lastTrackedStatusRef.current = doneData.placed_order.status;
              }
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsgId
                    ? { ...m, content: doneData.reply, traces: doneData.tool_traces }
                    : m
                )
              );
              speakText(doneData.reply);
              await refreshWorkspaceData();
            } else if (currentEvent === 'error') {
              throw new Error(String(payload.message || 'Streaming error'));
            }
          }
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Something went wrong';
      setMessages((prev) =>
        prev.map((m) => (m.id === assistantMsgId ? { ...m, content: `Error: ${msg}` } : m))
      );
    } finally {
      setStreaming(false);
      setLiveTraces([]);
    }
  }

  async function searchCatalog() {
    if (!token) return;
    const params = new URLSearchParams({ limit: '30' });
    if (searchQuery) params.set('query', searchQuery);
    if (cuisineFilter) params.set('cuisine', cuisineFilter);
    const res = await apiFetch<{ restaurants: RestaurantCard[] }>(`/api/restaurants?${params.toString()}`);
    setRestaurants(res.restaurants);
  }

  async function openRestaurantMenu(id: string) {
    const data = await apiFetch<{
      restaurant: RestaurantCard & { travel_minutes: number };
      dishes: MenuDish[];
    }>(`/api/restaurants/${id}/menu`);
    setSelectedRest(data);
  }

  async function modifyCart(dishId: string, quantity: number, mode: 'add' | 'set' = 'add', replaceCart = false) {
    try {
      const next = await apiFetch<CartView>('/api/cart/items', {
        method: 'POST',
        body: JSON.stringify({ dish_id: dishId, quantity, mode, replace_cart: replaceCart })
      });
      setCart(next);
      setPreviewConfirm(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Cart update failed';
      if (msg.includes('replace_cart')) {
        if (window.confirm(`${msg}\n\nReplace your current cart with this restaurant?`)) {
          await modifyCart(dishId, quantity, mode, true);
        }
      } else {
        setNotice(msg);
        setTimeout(() => setNotice(null), 4000);
      }
    }
  }

  async function handleCartCheckout() {
    try {
      if (!previewConfirm) {
        const preview = await apiFetch<{
          confirmation_id: string;
          total: number;
          requires_high_value_reconfirm: boolean;
        }>('/api/orders/preview', { method: 'POST', body: '{}' });
        setPreviewConfirm({ ...preview, high_value_step: 0 });
        return;
      }

      if (previewConfirm.requires_high_value_reconfirm && previewConfirm.high_value_step === 0) {
        setPreviewConfirm({ ...previewConfirm, high_value_step: 1 });
        return;
      }

      const placed = await apiFetch<OrderState>('/api/orders', {
        method: 'POST',
        body: JSON.stringify({
          confirmation_id: previewConfirm.confirmation_id,
          high_value_confirmed: previewConfirm.requires_high_value_reconfirm
        })
      });
      setPreviewConfirm(null);
      setActiveOrder(placed);
      lastTrackedStatusRef.current = placed.status;
      await refreshWorkspaceData();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Order failed');
    }
  }

  async function handleCancelOrder() {
    if (!activeOrder) return;
    try {
      const cancelled = await apiFetch<OrderState>(`/api/orders/${activeOrder.order_id}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Cancelled from dashboard' })
      });
      setActiveOrder(cancelled);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Cancel failed');
    }
  }

  async function handleCreateGroup() {
    const g = await apiFetch<GroupOrderData>('/api/group-orders', {
      method: 'POST',
      body: JSON.stringify({ restaurant_id: cart?.restaurant?.id })
    });
    setGroupOrder(g);
    setGroupJoinCode(g.code);
  }

  async function handleAddGroupItem() {
    if (!groupOrder) return;
    try {
      const res = await fetch(`/api/group-orders/${groupOrder.code}/items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ added_by: groupFriendName || 'Friend', dish_id: groupDishId, quantity: 1 })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message);
      setGroupOrder(data);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Failed to add to group order');
    }
  }

  async function handleImportGroup() {
    if (!groupOrder) return;
    try {
      const nextCart = await apiFetch<CartView>(`/api/group-orders/${groupOrder.code}/checkout`, {
        method: 'POST'
      });
      setCart(nextCart);
      setShowGroupModal(false);
      setNotice('Imported group order into your cart!');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Import failed');
    }
  }

  const quickPrompts = [
    'Order something spicy under 300 that arrives in 30 minutes',
    'Kuch halka Jain lunch bhejo',
    'Make it two',
    'Swap for something less spicy',
    'Order 10 paneer biryanis for the office',
    'Yes'
  ];

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-logo">TG</div>
          <div>
            <div className="brand-title">Twiggy Genie</div>
            <div className="brand-sub">AI Food Ordering · Remote Streamable HTTP MCP</div>
          </div>
        </div>

        <div className="topbar-meta">
          {user && (
            <>
              <span className="pill">
                <MapPin size={13} /> {user.city}
              </span>
              <span className="pill green">{user.diet.toUpperCase()}</span>
              {user.allergens.length > 0 && (
                <span className="pill red">
                  <ShieldAlert size={13} /> No {user.allergens.join(', ')}
                </span>
              )}
              <span className="pill amber">Budget ₹{user.budget}</span>
            </>
          )}
          {contextData && (
            <span className="pill accent">
              <Bot size={13} /> {contextData.llm.provider}
            </span>
          )}
          <button className="btn btn-sm" onClick={() => setShowGroupModal(true)}>
            <Users size={14} /> Group Order
          </button>
          <button className="btn btn-sm" onClick={() => setShowAuthModal(true)}>
            <User size={14} /> {user ? user.name.split(' ')[0] : 'Sign In'}
          </button>
        </div>
      </header>

      {notice && (
        <div
          style={{
            background: '#1e293b',
            borderBottom: '1px solid var(--accent)',
            padding: '8px 20px',
            fontSize: '0.84rem',
            textAlign: 'center'
          }}
        >
          {notice}
        </div>
      )}

      <main className="main-grid">
        <section className="panel">
          <div className="panel-header">
            <div className="tabs">
              <button
                className={`tab-btn ${activeTab === 'chat' ? 'active' : ''}`}
                onClick={() => setActiveTab('chat')}
              >
                <Sparkles size={15} /> Genie Chat (MCP Agent)
              </button>
              <button
                className={`tab-btn ${activeTab === 'browse' ? 'active' : ''}`}
                onClick={() => setActiveTab('browse')}
              >
                <Store size={15} /> Restaurants & Menus (120)
              </button>
            </div>
            <button
              className="btn btn-sm"
              title="Toggle spoken Genie replies"
              onClick={() => setVoiceEnabled((v) => !v)}
            >
              {voiceEnabled ? <Volume2 size={14} /> : <VolumeX size={14} />}
              {voiceEnabled ? 'Voice On' : 'Voice Off'}
            </button>
          </div>

          {contextData && (
            <div className="context-strip">
              <span>
                <strong>{contextData.time_of_day.slot}:</strong> {contextData.time_of_day.suggestion}
              </span>
              <span>·</span>
              <span>
                <strong>{contextData.city_weather.city}:</strong> {contextData.city_weather.summary}
              </span>
              {contextData.preferences.usual_dishes.length > 0 && (
                <>
                  <span>·</span>
                  <button
                    className="chip"
                    onClick={() =>
                      sendMessage(
                        `Order my usual ${contextData.preferences.usual_dishes[0].name} from ${contextData.preferences.usual_dishes[0].restaurant_name}`
                      )
                    }
                  >
                    Reorder usual: {contextData.preferences.usual_dishes[0].name}
                  </button>
                </>
              )}
            </div>
          )}

          {activeTab === 'chat' ? (
            <>
              <div className="chat-messages">
                {messages.map((m) => (
                  <div key={m.id} className={`msg msg-${m.role}`}>
                    <div>{renderFormattedText(m.content || (streaming ? 'Thinking...' : ''))}</div>
                    {m.traces && m.traces.length > 0 && (
                      <div className="trace-list">
                        {m.traces.map((t) => (
                          <div key={t.id} className="trace-card">
                            <div
                              className="trace-head"
                              onClick={() => setExpandedTrace(expandedTrace === t.id ? null : t.id)}
                            >
                              <span>
                                <span className="trace-tool">{t.tool}</span> — {t.summary}
                              </span>
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                <span className={`pill ${t.ok ? 'green' : 'red'}`} style={{ padding: '1px 7px' }}>
                                  {t.ok ? 'OK' : 'BLOCKED'} · {t.duration_ms}ms
                                </span>
                                {expandedTrace === t.id ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                              </span>
                            </div>
                            {expandedTrace === t.id && (
                              <pre className="trace-json">
                                {JSON.stringify({ args: t.args, result: t.result }, null, 2)}
                              </pre>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}

                {streaming && liveTraces.length > 0 && (
                  <div className="trace-list">
                    {liveTraces.map((t) => (
                      <div key={t.id} className="trace-card">
                        <span className="trace-tool">{t.tool}</span> — {t.summary}
                      </div>
                    ))}
                  </div>
                )}
                <div ref={chatEndRef} />
              </div>

              <div className="quick-prompts">
                {quickPrompts.map((p) => (
                  <button key={p} className="chip" onClick={() => sendMessage(p)} disabled={streaming || !token}>
                    {p}
                  </button>
                ))}
              </div>

              <form
                className="chat-input-bar"
                onSubmit={(e) => {
                  e.preventDefault();
                  void sendMessage();
                }}
              >
                <button
                  type="button"
                  className={`btn ${listening ? 'btn-danger' : ''}`}
                  onClick={toggleVoiceMic}
                  title="Voice ordering (Speech-to-Text)"
                >
                  {listening ? <MicOff size={16} /> : <Mic size={16} />}
                </button>
                <input
                  className="input"
                  placeholder="Ask Genie in English or Hinglish (e.g., spicy veg under 300 in 30 mins)..."
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  disabled={streaming || !token}
                />
                <button className="btn btn-primary" type="submit" disabled={streaming || !chatInput.trim()}>
                  <Send size={15} /> Send
                </button>
              </form>
            </>
          ) : (
            <div className="browse-body">
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <input
                  className="input"
                  style={{ flex: 1, minWidth: 180 }}
                  placeholder="Search restaurant or dish..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
                <select
                  className="input"
                  style={{ width: 170 }}
                  value={cuisineFilter}
                  onChange={(e) => setCuisineFilter(e.target.value)}
                >
                  <option value="">All Cuisines</option>
                  <option value="South Indian">South Indian</option>
                  <option value="North Indian">North Indian</option>
                  <option value="Biryani">Biryani</option>
                  <option value="Chinese">Chinese</option>
                  <option value="Street Food">Street Food</option>
                  <option value="Healthy">Healthy</option>
                  <option value="Desserts">Desserts</option>
                  <option value="Seafood">Seafood</option>
                </select>
                <button className="btn btn-primary" onClick={() => void searchCatalog()}>
                  Filter
                </button>
                {selectedRest && (
                  <button className="btn" onClick={() => setSelectedRest(null)}>
                    ← All Restaurants
                  </button>
                )}
              </div>

              {!selectedRest ? (
                <div className="rest-grid">
                  {restaurants.map((r) => (
                    <div key={r.id} className="rest-card">
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <strong>{r.name}</strong>
                        <span className={`pill ${r.is_open ? 'green' : 'red'}`}>
                          {r.is_open ? 'OPEN' : 'CLOSED'}
                        </span>
                      </div>
                      <div className="muted">
                        {r.cuisine} · ★ {r.rating} · ETA ~{r.estimated_eta_minutes}m
                      </div>
                      <div className="muted">{r.description}</div>
                      <button className="btn btn-sm btn-primary" onClick={() => void openRestaurantMenu(r.id)}>
                        View Menu ({r.id})
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10, maxHeight: '55vh', overflowY: 'auto' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                      <strong>{selectedRest.restaurant.name}</strong>{' '}
                      <span className="muted">
                        ({selectedRest.restaurant.cuisine} · Travel ~{selectedRest.restaurant.travel_minutes} mins)
                      </span>
                    </div>
                    <span className={`pill ${selectedRest.restaurant.is_open ? 'green' : 'red'}`}>
                      {selectedRest.restaurant.is_open ? 'OPEN' : 'CLOSED'}
                    </span>
                  </div>
                  {selectedRest.dishes.map((d) => (
                    <div key={d.id} className="dish-row">
                      <div>
                        <div>
                          <strong>{d.name}</strong> <span className="muted">({d.id})</span>{' '}
                          <span className="pill">{d.veg_type}</span>
                          {d.jain_friendly && <span className="pill green">Jain</span>}
                        </div>
                        <div className="muted">
                          ₹{d.price} · Spice {d.spice_level}/5 · ETA ~{d.estimated_eta_minutes}m
                          {d.allergens.length > 0 ? ` · Allergens: ${d.allergens.join(', ')}` : ''}
                        </div>
                        {!d.safe_for_user && (
                          <div style={{ color: '#fca5a5', fontSize: '0.76rem' }}>
                            Blocked: {d.blocked_reasons.join(' ')}
                          </div>
                        )}
                      </div>
                      <button
                        className="btn btn-sm btn-primary"
                        disabled={!d.safe_for_user}
                        onClick={() => void modifyCart(d.id, 1, 'add')}
                      >
                        <Plus size={14} /> Add
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>

        <aside className="sidebar-stack">
          <div className="panel">
            <div className="panel-header">
              <strong>
                <ShoppingBag size={16} style={{ verticalAlign: 'text-bottom', marginRight: 6 }} />
                Live Cart
              </strong>
              {cart && !cart.empty && (
                <button
                  className="btn btn-sm btn-danger"
                  onClick={async () => {
                    const cleared = await apiFetch<CartView>('/api/cart', { method: 'DELETE' });
                    setCart(cleared);
                    setPreviewConfirm(null);
                  }}
                >
                  <Trash2 size={13} /> Clear
                </button>
              )}
            </div>
            <div className="cart-body">
              {!cart || cart.empty ? (
                <div className="muted">Your cart is empty. Ask Genie or pick a dish from Menus.</div>
              ) : (
                <>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong>{cart.restaurant?.name}</strong>
                    <span className="pill">
                      <Clock size={12} /> ~{cart.estimated_eta_minutes}m
                    </span>
                  </div>
                  {cart.items.map((item) => (
                    <div key={item.dish_id} className="cart-item">
                      <div>
                        <div style={{ fontWeight: 600, fontSize: '0.86rem' }}>{item.name}</div>
                        <div className="muted">
                          ₹{item.unit_price} × {item.quantity} = ₹{item.line_total}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 4 }}>
                        <button
                          className="btn btn-sm"
                          onClick={() => void modifyCart(item.dish_id, item.quantity - 1, 'set')}
                        >
                          −
                        </button>
                        <button
                          className="btn btn-sm"
                          onClick={() => void modifyCart(item.dish_id, item.quantity + 1, 'set')}
                        >
                          +
                        </button>
                      </div>
                    </div>
                  ))}
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700, paddingTop: 6 }}>
                    <span>Total</span>
                    <span>₹{cart.total}</span>
                  </div>
                  {cart.requires_high_value_reconfirm && (
                    <div className="pill amber">Above ₹2,000 — Double confirmation required</div>
                  )}
                  {cart.exceeds_user_budget && (
                    <div className="pill red">Exceeds your default budget</div>
                  )}
                  <button className="btn btn-primary" onClick={() => void handleCartCheckout()}>
                    <CheckCircle2 size={15} />
                    {!previewConfirm
                      ? 'Preview Order'
                      : previewConfirm.requires_high_value_reconfirm && previewConfirm.high_value_step === 0
                        ? `Confirm High-Value ₹${previewConfirm.total} (1/2)`
                        : `Confirm & Place Order (₹${previewConfirm.total})`}
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="panel">
            <div className="panel-header">
              <strong>
                <Package size={16} style={{ verticalAlign: 'text-bottom', marginRight: 6 }} />
                Live Order Tracker (SSE)
              </strong>
              {activeOrder && (
                <span className={`pill ${activeOrder.status === 'CANCELLED' ? 'red' : 'green'}`}>
                  {activeOrder.status}
                </span>
              )}
            </div>
            <div className="tracker-body">
              {!activeOrder ? (
                <div className="muted">No orders yet. Once placed, status streams live via SSE.</div>
              ) : (
                <>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.84rem' }}>
                    <strong>{activeOrder.restaurant_name}</strong>
                    <span>
                      {activeOrder.order_id} · ₹{activeOrder.total}
                    </span>
                  </div>
                  <div className="stepper">
                    {ORDER_STEPS.map((st, idx) => {
                      const activeIdx = ORDER_STEPS.indexOf(
                        activeOrder.status as (typeof ORDER_STEPS)[number]
                      );
                      const done = activeOrder.status !== 'CANCELLED' && activeIdx >= idx;
                      return (
                        <div key={st} className={`step-dot ${done ? 'done' : ''}`}>
                          {st.replace(/_/g, ' ')}
                        </div>
                      );
                    })}
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {activeOrder.timeline.map((ev, i) => (
                      <div key={i} className="muted">
                        <strong>{ev.status}:</strong> {ev.note}
                      </div>
                    ))}
                  </div>
                  {['PLACED', 'ACCEPTED', 'PREPARING'].includes(activeOrder.status) && (
                    <button className="btn btn-sm btn-danger" onClick={() => void handleCancelOrder()}>
                      Cancel Order
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </aside>
      </main>

      {showAuthModal && (
        <div className="modal-backdrop">
          <div className="modal">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ margin: 0 }}>{user ? 'Profile, Guardrails & MCP Config' : 'Sign in to Twiggy Genie'}</h3>
              {user && (
                <button className="btn btn-sm" onClick={() => setShowAuthModal(false)}>
                  Close
                </button>
              )}
            </div>

            {!user ? (
              <>
                <div className="muted">Instant Demo Accounts (password: Twiggy@123):</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  <button className="btn btn-sm btn-primary" onClick={() => void handleDemoLogin('demo@twiggy.in')}>
                    Veg · No Peanut (Bengaluru)
                  </button>
                  <button className="btn btn-sm" onClick={() => void handleDemoLogin('jain@twiggy.in')}>
                    Jain · No Gluten (Mumbai)
                  </button>
                  <button className="btn btn-sm" onClick={() => void handleDemoLogin('nonveg@twiggy.in')}>
                    Non-Veg (Hyderabad)
                  </button>
                </div>

                <form onSubmit={handleAuthSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="tabs">
                    <button
                      type="button"
                      className={`tab-btn ${authMode === 'login' ? 'active' : ''}`}
                      onClick={() => setAuthMode('login')}
                    >
                      Log In
                    </button>
                    <button
                      type="button"
                      className={`tab-btn ${authMode === 'register' ? 'active' : ''}`}
                      onClick={() => setAuthMode('register')}
                    >
                      Create Account
                    </button>
                  </div>
                  {authMode === 'register' && (
                    <input
                      className="input"
                      placeholder="Your name"
                      value={authName}
                      onChange={(e) => setAuthName(e.target.value)}
                    />
                  )}
                  <input
                    className="input"
                    type="email"
                    required
                    placeholder="Email"
                    value={authEmail}
                    onChange={(e) => setAuthEmail(e.target.value)}
                  />
                  <input
                    className="input"
                    type="password"
                    required
                    placeholder="Password (min 6 chars)"
                    value={authPassword}
                    onChange={(e) => setAuthPassword(e.target.value)}
                  />
                  {authError && <div style={{ color: '#fca5a5', fontSize: '0.82rem' }}>{authError}</div>}
                  <button className="btn btn-primary" type="submit">
                    {authMode === 'login' ? 'Log In' : 'Sign Up'}
                  </button>
                </form>
              </>
            ) : (
              <>
                <div className="form-grid">
                  <label className="label">
                    City
                    <select
                      className="input"
                      value={user.city}
                      onChange={(e) => void saveProfile({ city: e.target.value })}
                    >
                      {['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'].map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="label">
                    Diet Preference
                    <select
                      className="input"
                      value={user.diet}
                      onChange={(e) =>
                        void saveProfile({ diet: e.target.value as UserProfile['diet'] })
                      }
                    >
                      <option value="veg">Veg</option>
                      <option value="jain">Jain</option>
                      <option value="eggetarian">Eggetarian</option>
                      <option value="nonveg">Non-Veg</option>
                    </select>
                  </label>
                  <label className="label">
                    Default Budget (₹)
                    <input
                      className="input"
                      type="number"
                      defaultValue={user.budget}
                      onBlur={(e) => void saveProfile({ budget: Number(e.target.value) || 500 })}
                    />
                  </label>
                  <label className="label">
                    Delivery Address
                    <input
                      className="input"
                      defaultValue={user.address}
                      onBlur={(e) => void saveProfile({ address: e.target.value })}
                    />
                  </label>
                </div>

                <div>
                  <div className="label" style={{ marginBottom: 6 }}>
                    Allergens (strictly blocked in MCP & Commerce code):
                  </div>
                  <div className="checkbox-row">
                    {ALL_ALLERGENS.map((alg) => {
                      const active = user.allergens.includes(alg);
                      return (
                        <label key={alg} className="check-pill">
                          <input
                            type="checkbox"
                            checked={active}
                            onChange={() => {
                              const next = active
                                ? user.allergens.filter((x) => x !== alg)
                                : [...user.allergens, alg];
                              void saveProfile({ allergens: next });
                            }}
                          />
                          {alg}
                        </label>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <div className="label" style={{ marginBottom: 4 }}>
                    MCP Remote Endpoint & Bearer Token (Claude Desktop / Cursor / MCP Inspector):
                  </div>
                  <div className="code-block">
                    {JSON.stringify(
                      {
                        url: `${window.location.origin}/mcp`,
                        transport: 'streamable-http',
                        headers: { Authorization: `Bearer ${token}` }
                      },
                      null,
                      2
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                    <button
                      className="btn btn-sm"
                      onClick={() => {
                        void navigator.clipboard.writeText(token);
                        setNotice('Bearer token copied!');
                      }}
                    >
                      <Copy size={13} /> Copy Bearer Token
                    </button>
                    <button
                      className="btn btn-sm btn-danger"
                      onClick={() => {
                        localStorage.removeItem('twiggy_token');
                        setToken('');
                        setUser(null);
                      }}
                    >
                      Log Out
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {showGroupModal && (
        <div className="modal-backdrop">
          <div className="modal">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ margin: 0 }}>Shared Group Order (Bonus)</h3>
              <button className="btn btn-sm" onClick={() => setShowGroupModal(false)}>
                Close
              </button>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              {token && (
                <button className="btn btn-primary" onClick={() => void handleCreateGroup()}>
                  Create Group Room
                </button>
              )}
              <input
                className="input"
                placeholder="Enter Group Code (e.g. GRP...)"
                value={groupJoinCode}
                onChange={(e) => setGroupJoinCode(e.target.value)}
              />
              <button
                className="btn"
                onClick={async () => {
                  const res = await fetch(`/api/group-orders/${encodeURIComponent(groupJoinCode)}`);
                  if (res.ok) setGroupOrder(await res.json());
                }}
              >
                Join
              </button>
            </div>

            {groupOrder && (
              <>
                <div className="pill accent">
                  Room {groupOrder.code} · Share URL: {`${window.location.origin}/?group=${groupOrder.code}`}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    className="input"
                    placeholder="Your name"
                    value={groupFriendName}
                    onChange={(e) => setGroupFriendName(e.target.value)}
                  />
                  <input
                    className="input"
                    placeholder="Dish ID (e.g. D0001)"
                    value={groupDishId}
                    onChange={(e) => setGroupDishId(e.target.value)}
                  />
                  <button className="btn btn-primary" onClick={() => void handleAddGroupItem()}>
                    Add
                  </button>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {groupOrder.items.map((it, idx) => (
                    <div key={idx} className="cart-item">
                      <span>
                        <strong>{it.added_by}:</strong> {it.dish_name} ({it.dish_id})
                      </span>
                      <span>₹{it.price * it.quantity}</span>
                    </div>
                  ))}
                  {groupOrder.items.length === 0 && <div className="muted">No items added yet.</div>}
                </div>
                {token && groupOrder.items.length > 0 && (
                  <button className="btn btn-primary" onClick={() => void handleImportGroup()}>
                    Import Group Items to My Cart (₹{groupOrder.total})
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
