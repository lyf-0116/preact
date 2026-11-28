import { NULL, SVG_NAMESPACE } from '../constants';
import options from '../options';

// Per-instance unique key for the event clock stamp. Each Preact copy on the
// page gets its own Symbol so that stamps on shared event objects can never
// collide across instances.
let EVENT_DISPATCHED = Symbol();

function setStyle(style, key, value) {
	if (value == NULL) value = '';
	if (key[0] == '-') {
		style.setProperty(key, value);
	} else {
		style[key] = value;
	}
}

const CAPTURE_REGEX = /(PointerCapture)$|Capture$/i;

// A logical clock to solve issues like https://github.com/preactjs/preact/issues/3927.
// When the DOM performs an event it leaves micro-ticks in between bubbling up which means that
// an event can trigger on a newly reated DOM-node while the event bubbles up.
//
// Originally inspired by Vue
// (https://github.com/vuejs/core/blob/caeb8a68811a1b0f79/packages/runtime-dom/src/modules/events.ts#L90-L101),
// but modified to use a logical clock instead of Date.now() in case event handlers get attached
// and events get dispatched during the same millisecond.
//
// The clock is incremented after each new event dispatch. This allows 1 000 000 new events
// per second for over 280 years before the value reaches Number.MAX_SAFE_INTEGER (2**53 - 1).
let eventClock = 0;

/**
 * Set a property value on a DOM node
 * @param {import('../internal').PreactElement} dom The DOM node to modify
 * @param {string} name The name of the property to set
 * @param {*} value The value to set the property to
 * @param {*} oldValue The old value the property had
 * @param {string} namespace Whether or not this DOM node is an SVG node or not
 */
export function setProperty(dom, name, value, oldValue, namespace) {
	let useCapture;

	if (name == 'style') {
		if (typeof value == 'string') {
			dom.style.cssText = value;
		} else {
			if (typeof oldValue == 'string') {
				dom.style.cssText = oldValue = '';
			}

			if (oldValue) {
				for (name in oldValue) {
					if (!(value && name in value)) {
						setStyle(dom.style, name);
					}
				}
			}

			if (value) {
				for (name in value) {
					if (!oldValue || value[name] !== oldValue[name]) {
						setStyle(dom.style, name, value[name]);
					}
				}
			}
		}
	}
	// Benchmark for comparison: https://esbench.com/bench/574c954bdb965b9a00965ac6
	else if (name[0] == 'o' && name[1] == 'n') {
		if (typeof value != 'function') value = NULL;

		// Handlers are keyed by prop name and every prop name gets its own proxy,
		// so swapping one (e.g. an inline arrow function on every render) is a
		// single store. The event name is only derived to attach or remove it.
		(dom._listeners || (dom._listeners = {}))[name] = value;

		if (!value || typeof oldValue != 'function') {
			const proxy =
				eventProxies[name] || (eventProxies[name] = createEventProxy(name));
			// The attach time belongs to the listener, not to the handler: one
			// function can back several listeners that were attached at different
			// times.
			(dom._attached || (dom._attached = {}))[name] = eventClock;
			useCapture = name != (name = name.replace(CAPTURE_REGEX, '$1'));

			// Infer correct casing for DOM built-in events: `onClick` -> `click`.
			// Only names starting with an uppercase letter are lowercased, so
			// camelCase custom events keep their casing: `onionChange` -> `ionChange`.
			name = name.slice(2);
			if (name[0] < 'a') name = name.toLowerCase();

			if (value) {
				dom.addEventListener(name, proxy, useCapture);
			} else {
				dom.removeEventListener(name, proxy, useCapture);
			}
		}
	} else {
		if (namespace == SVG_NAMESPACE) {
			// Normalize incorrect prop usage for SVG:
			// - xlink:href / xlinkHref --> href (xlink:href was removed from SVG and isn't needed)
			// - className --> class
			name = name.replace(/xlink(H|:h)/, 'h').replace(/sName$/, 's');
		} else if (
			name != 'width' &&
			name != 'height' &&
			name != 'href' &&
			name != 'list' &&
			name != 'form' &&
			// Default value in browsers is `-1` and an empty string is
			// cast to `0` instead
			name != 'tabIndex' &&
			name != 'download' &&
			name != 'rowSpan' &&
			name != 'colSpan' &&
			name != 'role' &&
			name != 'popover' &&
			name in dom
		) {
			try {
				dom[name] = value == NULL ? '' : value;
				return;
			} catch (e) {}
		}

		// aria- and data- attributes have no boolean representation.
		// A `false` value is different from the attribute not being
		// present, so we can't remove it. For non-boolean aria
		// attributes we could treat false as a removal, but the
		// amount of exceptions would cost too many bytes. On top of
		// that other frameworks generally stringify `false`.

		// Never serialize functions as attribute values.
		if (typeof value == 'function') return;
		if (value != NULL && (value !== false || name[4] == '-')) {
			dom.setAttribute(name, name == 'popover' && value == true ? '' : value);
		} else {
			dom.removeAttribute(name);
		}
	}
}

/**
 * Normalize a prop name to the attribute name it reflects to, mirroring the
 * normalization `setProperty` applies when writing. Used to compare props
 * against the serialized attributes of DOM claimed during hydration, where
 * HTML attribute names are lowercase and `className`/`htmlFor`/`defaultValue`
 * style props show up under their reflected attribute name.
 * @param {string} name The prop name
 * @param {string} namespace Whether or not this DOM node is an SVG node or not
 * @returns {string} The attribute name the prop reflects to
 */
function getReflectedAttrName(name, namespace) {
	if (namespace == SVG_NAMESPACE) {
		return name.replace(/xlink(H|:h)/, 'h').replace(/sName$/, 's');
	}
	if (name == 'className') return 'class';
	if (name == 'htmlFor') return 'for';
	if (name == 'defaultValue') return 'value';
	if (name == 'defaultChecked') return 'checked';
	// HTML content attributes serialize in lowercase.
	return name.toLowerCase();
}

/**
 * Check whether any prop of the vnode claims the given serialized attribute,
 * so hydration correction doesn't remove attributes that a prop (possibly
 * under a different name, e.g. `className` for `class`) still sets.
 * @param {object} newProps The props of the claiming vnode
 * @param {string} attrName The serialized attribute name
 * @param {string} namespace Whether or not this DOM node is an SVG node or not
 * @returns {boolean}
 */
function hasClaimingProp(newProps, attrName, namespace) {
	if (attrName in newProps) return true;
	for (let name in newProps) {
		if (getReflectedAttrName(name, namespace) == attrName) return true;
	}
	return false;
}

/**
 * Check whether the inline styles of a claimed element already match the
 * style prop, so matching styles aren't rewritten during hydration
 * correction.
 * @param {import('../internal').PreactElement} dom The DOM node to check
 * @param {string | object} value The style prop value
 * @param {string} oldValue The serialized style attribute, if present
 * @returns {boolean}
 */
function styleMatches(dom, value, oldValue) {
	if (typeof value == 'string') {
		return oldValue == value || dom.style.cssText == value;
	}

	let key,
		length = 0;
	for (key in value) {
		length++;
		if (
			(key[0] == '-' ? dom.style.getPropertyValue(key) : dom.style[key]) !=
			value[key]
		) {
			return false;
		}
	}
	return length == dom.style.length;
}

/**
 * Reconcile the attributes of an element claimed during hydration with the
 * props of the vnode that claimed it. This runs after the whole tree has
 * committed: correcting during the diff would race refs and layout effects,
 * while deferring it past the commit would paint a frame with stale
 * attributes.
 *
 * Form state (`value`/`checked`) is deliberately skipped: the DOM holds the
 * live value, which may contain input from before hydration completed or
 * state restored by the browser, and must not be overwritten. All other
 * attributes are compared with the same normalization and removal semantics
 * that `setProperty` writes with (class/className, style, booleans), so
 * matching attributes are left untouched.
 * @param {import('../internal').PreactElement} dom The claimed DOM element
 * @param {object} newProps The props of the vnode that claimed it
 * @param {object} oldProps The attributes read from `dom` when it was claimed
 * @param {string} namespace Whether or not this DOM node is an SVG node or not
 */
export function correctHydratedProps(dom, newProps, oldProps, namespace) {
	let name, attrName, value, oldValue;

	// Remove attributes that no prop claims, mirroring the removal pass of a
	// regular diff. `value`/`checked` are form state and stay untouched.
	for (attrName in oldProps) {
		if (
			attrName != 'value' &&
			attrName != 'checked' &&
			!hasClaimingProp(newProps, attrName, namespace)
		) {
			setProperty(dom, attrName, NULL, oldProps[attrName], namespace);
		}
	}

	for (name in newProps) {
		value = newProps[name];
		if (
			name == 'children' ||
			name == 'dangerouslySetInnerHTML' ||
			name == 'value' ||
			name == 'checked' ||
			typeof value == 'function'
		) {
			continue;
		}

		attrName = getReflectedAttrName(name, namespace);
		oldValue = oldProps[attrName];

		if (value == NULL || (value === false && name[4] != '-')) {
			// `setProperty` removes these, so only a serialized attribute
			// that is still present needs correcting. aria-/data- stringify
			// `false` instead and fall through to the string comparison.
			if (oldValue != NULL) {
				setProperty(dom, name, value, oldValue, namespace);
			}
		} else if (name == 'style') {
			if (!styleMatches(dom, value, oldValue)) {
				setProperty(dom, name, value, oldValue, namespace);
			}
		} else if (value === true && name[4] != '-') {
			// Booleans only require the attribute to be present; a
			// serialized `false` (e.g. `draggable="false"`) is corrected.
			if (oldValue == NULL || oldValue == 'false') {
				setProperty(dom, name, value, oldValue, namespace);
			}
		} else if (oldValue !== String(value)) {
			setProperty(dom, name, value, oldValue, namespace);
		}
	}
}

/**
 * Create an event proxy function.
 * @param {string} name The prop name the handler is stored under.
 * @private
 */
function createEventProxy(name) {
	/**
	 * Proxy an event to hooked event handlers
	 * @param {import('../internal').PreactEvent} e The event object from the browser
	 * @private
	 */
	return function (e) {
		let eventHandler = this._listeners;
		if (eventHandler) {
			eventHandler = eventHandler[name];
			if (e[EVENT_DISPATCHED] == NULL) {
				e[EVENT_DISPATCHED] = eventClock++;

				// When `e[EVENT_DISPATCHED]` is smaller than the time when the targeted event
				// listener was attached we know we have bubbled up to an element that was added
				// during patching the DOM.
			} else if (e[EVENT_DISPATCHED] < this._attached[name]) {
				return;
			}
			return eventHandler(options.event ? options.event(e) : e);
		}
	};
}

/** @type {Record<string, (e: Event) => any>} */
const eventProxies = {};
