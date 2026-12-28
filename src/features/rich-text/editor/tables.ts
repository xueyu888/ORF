import { orfSchema } from "@orf/rich-text/document";
import type { Node } from "prosemirror-model";
import { TextSelection, type Command } from "prosemirror-state";
import {
  deleteColumn, deleteRow, deleteTable,
  goToNextCell, isInTable, selectedRect,
} from "prosemirror-tables";

const { table, tableHeader, tableCell, tableRow } = orfSchema.nodes;

function bodyRow(header: Node) {
  return tableRow.create(null, header.children.map(cell => tableCell.create({ align: cell.attrs.align })));
}

export function emptyTable() {
  const header = tableRow.create(null, Array.from({ length: 3 }, () => tableHeader.create()));
  return table.create(null, [header, bodyRow(header), bodyRow(header)]);
}

// ORF fixes the first row as the header and stores alignment per column.
function insertRow(move: boolean): Command {
  return (state, dispatch) => {
    if (!isInTable(state)) return false;
    if (dispatch) {
      const { table, tableStart, bottom } = selectedRect(state);
      let pos = tableStart;
      for (let row = 0; row < bottom; row++) pos += table.child(row).nodeSize;
      const tr = state.tr.insert(pos, bodyRow(table.child(0)));
      if (move) tr.setSelection(TextSelection.create(tr.doc, pos + 2));
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

const selectNext = goToNextCell(1);
export const nextCell: Command = (state, dispatch) =>
  selectNext(state, dispatch) || insertRow(true)(state, dispatch);

function alignColumns(align: "left" | "center" | "right"): Command {
  return (state, dispatch) => {
    if (!isInTable(state)) return false;
    if (dispatch) {
      const { tableStart, map, left, right } = selectedRect(state);
      const tr = state.tr;
      for (let row = 0; row < map.height; row++) {
        for (let col = left; col < right; col++) {
          tr.setNodeAttribute(tableStart + map.map[row * map.width + col], "align", align);
        }
      }
      dispatch(tr);
    }
    return true;
  };
}

export const tableCommands = {
  addRow: insertRow(false),
  addColumn(state, dispatch) {
    if (!isInTable(state)) return false;
    if (dispatch) {
      const { map, table, tableStart, right } = selectedRect(state);
      const tr = state.tr;
      for (let row = map.height - 1; row >= 0; row--) {
        tr.insert(tableStart + map.positionAt(row, right, table), row ? tableCell.create() : tableHeader.create());
      }
      dispatch(tr);
    }
    return true;
  },
  deleteTable,
  deleteRow(state, dispatch) {
    return isInTable(state) && selectedRect(state).top > 0 && deleteRow(state, dispatch);
  },
  deleteColumn(state, dispatch) {
    if (!isInTable(state)) return false;
    const { left, right, map } = selectedRect(state);
    return map.width - (right - left) >= 2 && deleteColumn(state, dispatch);
  },
  alignLeft: alignColumns("left"),
  alignCenter: alignColumns("center"),
  alignRight: alignColumns("right"),
} satisfies Record<string, Command>;
