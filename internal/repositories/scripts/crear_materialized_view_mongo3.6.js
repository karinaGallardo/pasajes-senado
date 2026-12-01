// Vista materializada de personal vigente para Pasajes.
// Compatible con MongoDB 3.6.
//
// Regla de negocio: cada persona tiene un solo vínculo vigente. Si existen un
// ítem permanente y un eventual al mismo tiempo, gana el de fecha de inicio
// efectiva más reciente. Para un eventual, una adenda aprobada y vigente
// reemplaza la escala/cargo del contrato base. Un senador solo se publica como
// senador si no tiene un vínculo laboral vigente.

// Bolivia no tiene horario de verano; se usa su fecha local para contratos
// almacenados como strings YYYY-MM-DD.
var currentDate = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString().slice(0, 10);
// Equivalente como Date a medianoche local (UTC-4) para contratos guardados como Date.
var currentDateObj = new Date(currentDate + "T04:00:00.000Z");

// Los campos de fecha pueden ser string "YYYY-MM-DD" o Date (futuro). Estas
// comparaciones son seguras para ambos tipos: cada rama compara contra el valor
// del mismo tipo. Si el campo no existe, $type devuelve "missing" y no casa.
function lteFecha(field, strVal, dateVal) {
  return {
    $or: [
      { $and: [{ $eq: [{ $type: field }, "string"] }, { $lte: [field, strVal] }] },
      { $and: [{ $eq: [{ $type: field }, "date"] }, { $lte: [field, dateVal] }] },
    ],
  };
}

function gteFecha(field, strVal, dateVal) {
  return {
    $or: [
      { $and: [{ $eq: [{ $type: field }, "string"] }, { $gte: [field, strVal] }] },
      { $and: [{ $eq: [{ $type: field }, "date"] }, { $gte: [field, dateVal] }] },
    ],
  };
}

// Índices requeridos para resolver el vínculo vigente sin recorrer toda la
// historia contractual por cada persona. createIndex es idempotente.
db.getCollection("permanents").createIndex({ people: 1, active: 1, startDate: -1 });
db.getCollection("eventuals").createIndex({ people: 1, state: 1, startDate: -1, endDate: 1 });
db.getCollection("modifyings").createIndex({ mainContract: 1, state: 1, startDate: -1, endDate: 1 });
db.getCollection("senadores").createIndex({ ci: 1, active: 1 });
db.getCollection("senadores").createIndex({ suplente: 1, active: 1 });

var pipeline = [
  // 1. Ítem permanente vigente de la persona. Se consulta por permanents.people
  // y no por peoples.permanent, que puede apuntar a un registro histórico.
  {
    $lookup: {
      from: "permanents",
      let: { personId: "$_id" },
      pipeline: [
        {
          $match: {
            $expr: {
              $and: [
                { $eq: ["$people", "$$personId"] },
                { $eq: ["$active", true] },
                { $eq: [{ $type: "$disconnection" }, "missing"] },
                lteFecha("$startDate", currentDate, currentDateObj),
              ],
            },
          },
        },
        { $sort: { startDate: -1, _id: -1 } },
        { $limit: 1 },
        {
          $lookup: {
            from: "items",
            localField: "item",
            foreignField: "_id",
            as: "item_data",
          },
        },
        { $unwind: { path: "$item_data", preserveNullAndEmptyArrays: true } },
        {
          $project: {
            startDate: 1,
            "item_data.unit": 1,
            "item_data.denomination": 1,
          },
        },
      ],
      as: "permanente_vigente",
    },
  },
  { $addFields: { permanente_vigente: { $arrayElemAt: ["$permanente_vigente", 0] } } },

  // 2. Contrato eventual vigente. Las adendas se buscan por mainContract:
  // no se usa peoples.eventual, que solo puede conservar un contrato anterior.
  {
    $lookup: {
      from: "eventuals",
      let: { personId: "$_id" },
      pipeline: [
        {
          $match: {
            $expr: {
              $and: [
                { $eq: ["$people", "$$personId"] },
                { $in: ["$state", ["APROBADO", "MODIFICADO"]] },
                lteFecha("$startDate", currentDate, currentDateObj),
              ],
            },
          },
        },
        {
          $lookup: {
            from: "modifyings",
            let: { contractId: "$_id" },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $eq: ["$mainContract", "$$contractId"] },
                      { $eq: ["$state", "APROBADO"] },
                      lteFecha("$startDate", currentDate, currentDateObj),
                      gteFecha("$endDate", currentDate, currentDateObj),
                    ],
                  },
                },
              },
              { $sort: { startDate: -1, _id: -1 } },
              { $limit: 1 },
              { $project: { startDate: 1, endDate: 1, scale: 1 } },
            ],
            as: "adenda_vigente",
          },
        },
        { $addFields: { adenda_vigente: { $arrayElemAt: ["$adenda_vigente", 0] } } },
        {
          $match: {
            $expr: {
              $or: [
                { $eq: [{ $type: "$adenda_vigente" }, "object"] },
                gteFecha("$endDate", currentDate, currentDateObj),
              ],
            },
          },
        },
        {
          $addFields: {
            fecha_inicio_efectiva: { $ifNull: ["$adenda_vigente.startDate", "$startDate"] },
            escala_efectiva: { $ifNull: ["$adenda_vigente.scale", "$scale"] },
          },
        },
        { $sort: { fecha_inicio_efectiva: -1, _id: -1 } },
        { $limit: 1 },
        {
          $lookup: {
            from: "eventual_units",
            localField: "unit",
            foreignField: "_id",
            as: "unit_data",
          },
        },
        { $unwind: { path: "$unit_data", preserveNullAndEmptyArrays: true } },
        {
          $lookup: {
            from: "eventual_scales",
            localField: "escala_efectiva",
            foreignField: "_id",
            as: "scale_data",
          },
        },
        { $unwind: { path: "$scale_data", preserveNullAndEmptyArrays: true } },
        {
          $project: {
            fecha_inicio_efectiva: 1,
            "unit_data.unit": 1,
            "scale_data.position": 1,
          },
        },
      ],
      as: "eventual_vigente",
    },
  },
  { $addFields: { eventual_vigente: { $arrayElemAt: ["$eventual_vigente", 0] } } },

  // 3. Se elige un solo vínculo. En empate se prioriza el eventual, pues suele
  // representar el cambio administrativo más reciente sobre un ítem previo.
  {
    $addFields: {
      tipo_vinculo_vigente: {
        $switch: {
          branches: [
            {
              case: {
                $and: [
                  { $eq: [{ $type: "$eventual_vigente" }, "object"] },
                  {
                    $or: [
                      {
                        $and: [
                          { $eq: [{ $type: "$eventual_vigente.fecha_inicio_efectiva" }, "string"] },
                          { $eq: [{ $type: "$permanente_vigente.startDate" }, "string"] },
                          { $gte: ["$eventual_vigente.fecha_inicio_efectiva", "$permanente_vigente.startDate"] },
                        ],
                      },
                      {
                        $and: [
                          { $eq: [{ $type: "$eventual_vigente.fecha_inicio_efectiva" }, "date"] },
                          { $eq: [{ $type: "$permanente_vigente.startDate" }, "date"] },
                          { $gte: ["$eventual_vigente.fecha_inicio_efectiva", "$permanente_vigente.startDate"] },
                        ],
                      },
                      {
                        $and: [
                          { $eq: [{ $type: "$eventual_vigente.fecha_inicio_efectiva" }, "date"] },
                          { $ne: [{ $type: "$permanente_vigente.startDate" }, "date"] },
                        ],
                      },
                    ],
                  },
                ],
              },
              then: "FUNCIONARIO_EVENTUAL",
            },
            {
              case: { $eq: [{ $type: "$permanente_vigente" }, "object"] },
              then: "FUNCIONARIO_PERMANENTE",
            },
          ],
          default: null,
        },
      },
    },
  },

  // 4. Los datos senatoriales solo aplican si no hay vínculo laboral vigente.
  {
    $lookup: {
      from: "senadores",
      let: { personCI: "$ci" },
      pipeline: [
        {
          $match: {
            $expr: {
              $and: [
                { $eq: ["$ci", "$$personCI"] },
                { $eq: ["$active", true] },
              ],
            },
          },
        },
        { $limit: 1 },
      ],
      as: "datos_senador",
    },
  },
  { $addFields: { datos_senador: { $arrayElemAt: ["$datos_senador", 0] } } },
  {
    $lookup: {
      from: "senadores",
      let: { personCI: "$ci" },
      pipeline: [
        {
          $match: {
            $expr: {
              $and: [
                { $eq: ["$suplente", "$$personCI"] },
                { $eq: ["$active", true] },
              ],
            },
          },
        },
        { $project: { ci: 1 } },
        { $limit: 1 },
      ],
      as: "titular_relacionado",
    },
  },
  { $addFields: { titular_relacionado: { $arrayElemAt: ["$titular_relacionado", 0] } } },

  // 5. Proyección final: una persona, un tipo y un cargo/dependencia coherentes.
  {
    $project: {
      _id: 1,
      firstname: 1,
      secondname: 1,
      lastname: 1,
      surname: 1,
      ci: 1,
      cie: 1,
      nacdate: 1,
      nationality: 1,
      email: 1,
      phone: 1,
      address: 1,
      nua: 1,
      account: 1,
      gender: 1,
      biometricId: 1,
      photo: 1,
      tipo_funcionario: {
        $switch: {
          branches: [
            { case: { $ne: ["$tipo_vinculo_vigente", null] }, then: "$tipo_vinculo_vigente" },
            {
              case: { $eq: [{ $type: "$datos_senador" }, "object"] },
              then: {
                $cond: [
                  { $eq: [{ $type: "$titular_relacionado" }, "object"] },
                  "SENADOR_SUPLENTE",
                  "SENADOR_TITULAR",
                ],
              },
            },
          ],
          default: null,
        },
      },
      dependencia: {
        $switch: {
          branches: [
            { case: { $eq: ["$tipo_vinculo_vigente", "FUNCIONARIO_EVENTUAL"] }, then: "$eventual_vigente.unit_data.unit" },
            { case: { $eq: ["$tipo_vinculo_vigente", "FUNCIONARIO_PERMANENTE"] }, then: "$permanente_vigente.item_data.unit" },
          ],
          default: "$$REMOVE",
        },
      },
      cargo: {
        $switch: {
          branches: [
            { case: { $eq: ["$tipo_vinculo_vigente", "FUNCIONARIO_EVENTUAL"] }, then: "$eventual_vigente.scale_data.position" },
            { case: { $eq: ["$tipo_vinculo_vigente", "FUNCIONARIO_PERMANENTE"] }, then: "$permanente_vigente.item_data.denomination" },
          ],
          default: "$$REMOVE",
        },
      },
      senador_data: {
        $cond: {
          if: {
            $and: [
              { $eq: ["$tipo_vinculo_vigente", null] },
              { $eq: [{ $type: "$datos_senador" }, "object"] },
            ],
          },
          then: {
            departamento: "$datos_senador.departamento",
            sigla: "$datos_senador.sigla",
            su_suplente_ci: "$datos_senador.suplente",
            su_titular_ci: "$titular_relacionado.ci",
            gestion: "$datos_senador.gestion",
            active: "$datos_senador.active",
          },
          else: "$$REMOVE",
        },
      },
    },
  },
  {
    $match: {
      tipo_funcionario: { $ne: null },
    },
  },
  { $out: "view_people_pasajes" },
];

db.getCollection("peoples").aggregate(pipeline);

print("Colección creada 'view_people_pasajes' con éxito.");
