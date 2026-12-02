import { POSE_JOINTS, POSE_ROOT_YAW_LIMIT } from '../../../worker/shared/pose-contract.mjs';

const jointGroups = [
  ['头部与躯干', ['head', 'neck', 'chest', 'spine', 'pelvis']],
  ['手臂', ['leftShoulder', 'leftElbow', 'leftWrist', 'rightShoulder', 'rightElbow', 'rightWrist']],
  ['腿部', ['leftHip', 'leftKnee', 'leftAnkle', 'rightHip', 'rightKnee', 'rightAnkle']],
];

export function createPoseAdjustments(React) {
  const h = React.createElement;

  function Angle({ label, name, value, limits: [min, max], onChange }) {
    const [entry, setEntry] = React.useState(null);

    function apply(angle) {
      const next = Math.round(Math.max(min, Math.min(max, angle)) * 1000) / 1000;
      if (next !== value) onChange(next);
    }

    return h(
      'div',
      { className: 'novel-pose-adjustments__axis' },
      h('span', null, label),
      h('input', {
        type: 'range',
        min,
        max,
        step: 1,
        value,
        'aria-label': name,
        'aria-valuetext': value + ' 度',
        onChange: (event) => apply(event.currentTarget.valueAsNumber),
      }),
      h(
        'div',
        { className: 'novel-pose-adjustments__angle' },
        h('input', {
          type: 'number',
          inputMode: 'decimal',
          min,
          max,
          step: 0.1,
          value: entry ?? value,
          'aria-label': name + '角度',
          onChange(event) {
            const { value, valueAsNumber } = event.currentTarget;
            setEntry(value);
            if (Number.isFinite(valueAsNumber) && valueAsNumber >= min && valueAsNumber <= max)
              apply(valueAsNumber);
          },
          onBlur(event) {
            const angle = event.currentTarget.valueAsNumber;
            if (entry !== null && Number.isFinite(angle)) apply(angle);
            setEntry(null);
          },
          onKeyDown(event) {
            if (event.key === 'Enter') {
              event.preventDefault();
              event.currentTarget.blur();
            }
          },
        }),
        h('span', { 'aria-hidden': true }, '°'),
      ),
    );
  }

  return function PoseAdjustments({ pose, onChange, disabled, joint, onJointChange, supportedJoints }) {
    const selectId = React.useId();
    const available = supportedJoints ?? Object.keys(POSE_JOINTS);
    const selected = joint === 'rootYaw' || available.includes(joint) ? joint : 'head';
    const wholeBody = selected === 'rootYaw';
    const axes = wholeBody ? [POSE_ROOT_YAW_LIMIT] : POSE_JOINTS[selected].limits;
    const values = wholeBody ? [pose.rootYaw] : pose.joints[selected];
    const partName = wholeBody ? '人物朝向' : POSE_JOINTS[selected].label;

    function rotateAxis(index, value) {
      if (wholeBody) {
        onChange({ ...pose, rootYaw: value });
        return;
      }
      const angles = [...values];
      angles[index] = value;
      onChange({ ...pose, joints: { ...pose.joints, [selected]: angles } });
    }

    return h(
      'fieldset',
      { className: 'novel-pose-adjustments', disabled, 'aria-label': '姿势微调' },
      h(
        'div',
        { className: 'novel-pose-adjustments__part' },
        h('label', { htmlFor: selectId }, '部位'),
        h(
          'select',
          { id: selectId, value: selected, onChange: (event) => onJointChange(event.currentTarget.value) },
          h('option', { value: 'rootYaw' }, '人物朝向'),
          ...jointGroups.map(([label, keys]) =>
            h(
              'optgroup',
              { key: label, label },
              ...keys
                .filter((key) => available.includes(key))
                .map((key) => h('option', { key, value: key }, POSE_JOINTS[key].label)),
            ),
          ),
        ),
      ),
      ...axes.map((limits, index) => {
        const label = (wholeBody ? 'Y' : 'XYZ'[index]) + ' 轴';
        return h(Angle, {
          key: selected + ':' + index,
          label,
          name: partName + ' ' + label,
          limits,
          value: values[index],
          onChange: (value) => rotateAxis(index, value),
        });
      }),
    );
  };
}
