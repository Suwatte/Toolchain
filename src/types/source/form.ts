import { JsonObject, PropWrapper } from "../utils";
import type { BasicURL } from "../networking";
import { LabeledOption } from "./tag";

export type UIForm = {
  sections: UISection[];
};

export type UISection = {
  header?: string;
  footer?: string;
  views: UIView[];
};

export type ValueProviding<T> = {
  id: string;
  title: string;
  currentValue?: T | null;
  defaultValue?: T | null;
  /** A short line under the title. Apps without subtitles leave it out. */
  subtitle?: string;
};

// -- Enums

export enum UIKeyboardType {
  ALPHANUMERIC,
  EMAIL,
  NUMERIC,
  NUMERIC_DECIMAL,
}

// -- Props Types

export type UIToggleProps = ValueProviding<boolean>;

export type UIDatePickerProps = ValueProviding<Date> & {
  max?: Date | null;
  min?: Date | null;
};

export type UIPickerProps = ValueProviding<string> & {
  options: LabeledOption[];
  /**
   * "segmented" draws a few short options side by side. Apps without it
   * show a menu.
   */
  style?: UIPickerStyle;
};

export type UIPickerStyle = "menu" | "segmented";

export type UISelectProps = ValueProviding<IncludeExclude> & {
  options: LabeledOption[];
  exclude: boolean;
};

export type IncludeExclude = { include: string[]; exclude: string[] };

export type UIStepperProps = ValueProviding<number> & {
  upperBound?: number;
  lowerBound?: number;
  allowDecimal?: boolean;
  step?: number;
  /**
   * "slider" draws a slider between `lowerBound` and `upperBound`, which it
   * needs. Apps without sliders show a stepper. Use `UISlider` to build one.
   */
  style?: UIStepperStyle;
};

export type UIStepperStyle = "stepper" | "slider";

/** A slider needs both bounds; the value is a number, as with a stepper. */
export type UISliderProps = ValueProviding<number> & {
  lowerBound: number;
  upperBound: number;
  allowDecimal?: boolean;
  step?: number;
};

export type UITextFieldProps = ValueProviding<string> & {
  placeholder?: string;
  keyboardType?: UIKeyboardType;
  isSecure?: boolean;
  isMultiline?: boolean;
};

export type UIWebViewButtonProps = {
  url: BasicURL;
  title: string;
};

export type UIOAuthButtonProps = {
  url: BasicURL;
  title: string;
};

/**
 * A button that calls the source's `onFormAction` with the form's id, this
 * button's id and the values on screen.
 *
 * Apps older than the "formButton" feature can't show a form holding it, so
 * add it only when `await appSupports("formButton")`.
 */
export type UIButtonProps = {
  id: string;
  title: string;
  subtitle?: string;
  /** An SF Symbol name, such as "arrow.clockwise". */
  systemImage?: string;
  /** "destructive" draws the button in red. */
  role?: "destructive";
  /** Asked before the action runs, such as "Log out of this account?". */
  confirmation?: string;
  /** "on" draws a checkmark when the button is in a title's menu. */
  state?: "on" | "off";
};

/**
 * A read-only row: `title` and `text` side by side, or `text` on its own.
 *
 * Apps older than the "formText" feature can't show a form holding it, so
 * add it only when `await appSupports("formText")`.
 */
export type UITextProps = {
  id?: string;
  title?: string;
  text: string;
};

// -- View Types

export type UIToggle = PropWrapper<"toggle", UIToggleProps>;
export type UIDatePicker = PropWrapper<"datepicker", UIDatePickerProps>;
export type UIPicker = PropWrapper<"picker", UIPickerProps>;
export type UISelect = PropWrapper<"select", UISelectProps>;
export type UIStepper = PropWrapper<"stepper", UIStepperProps>;
export type UITextField = PropWrapper<"textfield", UITextFieldProps>;
export type UIWebViewButton = PropWrapper<"webview", UIWebViewButtonProps>;
export type UIOAuthButton = PropWrapper<"oauth", UIOAuthButtonProps>;
export type UIButton = PropWrapper<"button", UIButtonProps>;
export type UIText = PropWrapper<"text", UITextProps>;

export type UIView =
  | UIToggle
  | UIDatePicker
  | UIPicker
  | UISelect
  | UIStepper
  | UITextField
  | UIWebViewButton
  | UIOAuthButton
  | UIButton
  | UIText;

// -- View Constructor Functions

export function UIToggle(props: UIToggleProps): UIToggle {
  return {
    toggle: { props },
  };
}

export function UIDatePicker(props: UIDatePickerProps): UIDatePicker {
  return {
    datepicker: { props },
  };
}

export function UIPicker(props: UIPickerProps): UIPicker {
  return {
    picker: { props },
  };
}

export function UISelect(props: UISelectProps): UISelect {
  return {
    select: {
      props,
    },
  };
}

export function UIStepper(props: UIStepperProps): UIStepper {
  return {
    stepper: { props },
  };
}

/**
 * A slider between two bounds. It is a stepper with the "slider" style, so
 * apps without sliders still show the setting, as a stepper.
 */
export function UISlider(props: UISliderProps): UIStepper {
  return {
    stepper: { props: { ...props, style: "slider" } },
  };
}

export function UITextField(props: UITextFieldProps): UITextField {
  return {
    textfield: { props },
  };
}

export function UIWebViewButton(props: UIWebViewButtonProps): UIWebViewButton {
  return {
    webview: {
      props,
    },
  };
}

export function UIOAuthButton(props: UIOAuthButtonProps): UIOAuthButton {
  return {
    oauth: {
      props,
    },
  };
}

export function UIButton(props: UIButtonProps): UIButton {
  return {
    button: { props },
  };
}

export function UIText(props: UITextProps): UIText {
  return {
    text: { props },
  };
}

// -- Form Actions

/** What the app does after `onFormAction`. Every field is optional. */
export type UIFormActionResult = {
  /** Shown in an alert titled with the button's title. */
  message?: string;
  /** An http or https link to open. Other schemes are ignored. */
  openURL?: string;
  /**
   * Fetch the form again, such as after logging out. From a title's menu,
   * the title page reloads instead.
   */
  reload?: boolean;
  /**
   * Opens another form in a sheet, such as a rating form. Its submits reach
   * `onFormSubmitted` and its buttons `onFormAction`, under `form.id`.
   * A message isn't shown when a form opens.
   */
  form?: UIFormPresentation;
};

export type UIFormPresentation = {
  id: string;
  title: string;
  form: UIForm;
};

// -- Populated Form

export type FormSchema = Record<string, UIView>;

type ResolveViewKind<T extends UIView> = T extends UIToggle
  ? boolean
  : T extends UIDatePicker
    ? string
    : T extends UIPicker
      ? string
      : T extends UISelect
        ? { include: string[]; exclude: string[] }
        : T extends UIStepper
          ? number
          : T extends UITextField
            ? string
            : T extends UIWebViewButton
              ? never
              : T extends UIOAuthButton
                ? never
                : T extends UIButton
                  ? never
                  : T extends UIText
                    ? never
                    : never;

export type PopulatedForm<T extends FormSchema = FormSchema> = {
  [K in keyof T]: ResolveViewKind<T[K]>;
};
