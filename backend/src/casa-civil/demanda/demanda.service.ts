import {
    BadRequestException,
    forwardRef,
    HttpException,
    Inject,
    Injectable,
    Logger,
    NotFoundException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { DemandaFinalidade, DemandaSituacao, DemandaStatus, Prisma } from '@prisma/client';
import { PessoaFromJwt } from 'src/auth/models/PessoaFromJwt';
import { Date2YMD } from 'src/common/date2ymd';
import { AnyPageTokenJwtBody, PAGINATION_TOKEN_TTL } from 'src/common/dto/paginated.dto';
import { RecordWithId } from 'src/common/dto/record-with-id.dto';
import { HtmlSanitizer } from 'src/common/html-sanitizer';
import { Object2Hash } from 'src/common/object2hash';
import { PrismaHelpers } from 'src/common/PrismaHelpers';
import { SmaeConfigService } from 'src/common/services/smae-config.service';
import { ReadOnlyBooleanType } from 'src/common/TypeReadOnly';
import { CreateGeoEnderecoReferenciaDto, FindGeoEnderecoReferenciaDto } from 'src/geo-loc/entities/geo-loc.entity';
import { GeoLocService } from 'src/geo-loc/geo-loc.service';
import { PrismaService } from 'src/prisma/prisma.service';
import {
    BuildArquivoBaseDto,
    PrismaArquivoComPreviewPayload,
    PrismaArquivoComPreviewSelect,
} from 'src/upload/arquivo-preview.helper';
import { UploadService } from 'src/upload/upload.service';
import { uuidv7 } from 'uuidv7';
import { ObjectDiff } from '../../common/objectDiff';
import { CacheKVService } from '../../common/services/cache-kv.service';
import { CreateDemandaAcaoDto } from './dto/acao.dto';
import { CreateDemandaDto, UpdateDemandaDto } from './dto/create-demanda.dto';
import { EnviarEmailParlamentaresDto } from './dto/enviar-email-parlamentares.dto';
import { FilterDemandaDto } from './dto/filter-demanda.dto';
import { FilterDemandaEmailParlamentarDto } from './dto/filter-demanda-email-parlamentar.dto';
import { DemandaDetailDto, DemandaHistoricoDto, DemandaPermissoesDto, ListDemandaDto } from './entities/demanda.entity';
import { ListDemandaEmailParlamentarDto } from './entities/demanda-email-parlamentar.entity';
import { TaskService } from '../../task/task.service';
import { OrgaoService } from '../../orgao/orgao.service';
import { FilterOrgaoDto } from '../../orgao/dto/filter-orgao.dto';
import { OrgaoReduzidoDto } from '../../orgao/entities/orgao.entity';

export const DemandaGetPermissionSet = async (
    user: PessoaFromJwt | undefined
): Promise<Array<Prisma.DemandaWhereInput>> => {
    const permissionsBaseSet: Prisma.Enumerable<Prisma.DemandaWhereInput> = [
        {
            removido_em: null,
        },
    ];
    if (!user) return permissionsBaseSet;

    // SERI (validadores) pode ver tudo
    if (user.hasSomeRoles(['CadastroDemanda.validar'])) {
        Logger.debug('roles CadastroDemanda.validar, ver todas as demandas');
        return permissionsBaseSet;
    }

    // Gestor Municipal só pode ver demandas do seu orgao
    Logger.verbose(`Adicionar ver demandas do orgao ${user.orgao_id} (Gestor Municipal)`);
    return [
        ...permissionsBaseSet,
        {
            orgao_id: user.orgao_id,
        },
    ];
};

@Injectable()
export class DemandaService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly uploadService: UploadService,
        @Inject(forwardRef(() => GeoLocService))
        private readonly geolocService: GeoLocService,
        private readonly cacheKvService: CacheKVService,
        private readonly smaeConfigService: SmaeConfigService,
        //
        @Inject(forwardRef(() => TaskService))
        private readonly taskService: TaskService,
        //
        @Inject(forwardRef(() => OrgaoService))
        private readonly orgaoService: OrgaoService,
        //
        private readonly jwtService: JwtService
    ) {}

    async create(dto: CreateDemandaDto, user: PessoaFromJwt): Promise<RecordWithId> {
        const created = await this.prisma.$transaction(
            async (prismaTxn: Prisma.TransactionClient): Promise<RecordWithId> => {
                // Valida acesso ao órgão
                await this.validateOrgaoAccess(prismaTxn, dto.orgao_id, user);

                // Valida valor contra DemandaConfig (limites por finalidade)
                await this.validateValor(prismaTxn, dto.valor, dto.finalidade);

                // Valida se área temática existe
                await this.validateAreaTematica(prismaTxn, dto.area_tematica_id);

                // Valida se ações existem e pertencem à área
                await this.validateAcoes(prismaTxn, dto.acao_ids ?? [], dto.area_tematica_id);

                // Valida arquivos (máx 3 com autoriza_divulgacao=true)
                if (dto.arquivos) {
                    await this.validateArquivos(dto.arquivos);
                }

                // Cria Demanda
                const demanda = await prismaTxn.demanda.create({
                    data: {
                        orgao_id: dto.orgao_id,
                        unidade_responsavel: dto.unidade_responsavel,
                        nome_responsavel: dto.nome_responsavel,
                        cargo_responsavel: dto.cargo_responsavel,
                        email_responsavel: dto.email_responsavel,
                        telefone_responsavel: dto.telefone_responsavel,
                        nome_projeto: dto.nome_projeto,
                        descricao: dto.descricao,
                        justificativa: dto.justificativa,
                        valor: dto.valor,
                        finalidade: dto.finalidade,
                        observacao: dto.observacao,
                        area_tematica_id: dto.area_tematica_id,
                        status: DemandaStatus.Registro,
                        data_status_atual: new Date(),
                        data_registro: new Date(),
                        criado_por: user.id,
                        criado_em: new Date(),
                    },
                });

                if (dto.acao_ids)
                    // Cria registros de junção DemandaAcao
                    for (const acaoId of dto.acao_ids) {
                        await prismaTxn.demandaAcao.create({
                            data: {
                                demanda_id: demanda.id,
                                acao_id: acaoId,
                                criado_por: user.id,
                            },
                        });
                    }

                // Cria referências de geolocalização via GeoLocService
                const geoTokens = dto.localizacoes?.filter((l) => l);
                if (geoTokens && geoTokens.length > 0) {
                    const geoDto = new CreateGeoEnderecoReferenciaDto();
                    geoDto.tokens = geoTokens;
                    geoDto.tipo = 'Endereco';
                    geoDto.demanda_id = demanda.id;

                    await this.geolocService.upsertGeolocalizacao(geoDto, user, prismaTxn, new Date());
                }

                // Cria registros DemandaArquivo
                if (dto.arquivos) {
                    for (const arq of dto.arquivos) {
                        const arquivoId = this.uploadService.checkUploadOrDownloadToken(arq.upload_token);

                        await prismaTxn.demandaArquivo.create({
                            data: {
                                demanda_id: demanda.id,
                                arquivo_id: arquivoId,
                                autoriza_divulgacao: arq.autoriza_divulgacao,
                                descricao: arq.descricao,
                                criado_por: user.id,
                            },
                        });
                    }
                }

                // Cria registro inicial de histórico
                await prismaTxn.demandaHistorico.create({
                    data: {
                        demanda_id: demanda.id,
                        status_anterior: null,
                        status_novo: DemandaStatus.Registro,
                        motivo: null,
                        criado_por: user.id,
                    },
                });

                return { id: demanda.id };
            },
            {
                isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
                maxWait: 15000,
                timeout: 30000,
            }
        );

        // Se uma ação foi solicitada, executa após a criação usando o serviço de ações
        if (dto.acao) {
            const acaoDto = new CreateDemandaAcaoDto();
            acaoDto.acao = dto.acao;
            acaoDto.demanda_id = created.id;
            acaoDto.motivo = dto.motivo;
            await this.createAcao(acaoDto, user);
        }

        return created;
    }

    async update(
        id: number,
        dto: UpdateDemandaDto,
        user: PessoaFromJwt,
        prismaTxn?: Prisma.TransactionClient
    ): Promise<RecordWithId> {
        // Se um cliente de transação for fornecido, executa dentro dele (sem nova transação)
        if (prismaTxn) {
            return this.updateInternal(id, dto, user, prismaTxn);
        }

        // Caso contrário, cria uma nova transação
        const updated = await this.prisma.$transaction(
            async (txn: Prisma.TransactionClient): Promise<RecordWithId> => {
                return this.updateInternal(id, dto, user, txn);
            },
            {
                isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
                maxWait: 15000,
                timeout: 30000,
            }
        );

        return updated;
    }

    private async updateInternal(
        id: number,
        dto: UpdateDemandaDto,
        user: PessoaFromJwt,
        prismaTxn: Prisma.TransactionClient
    ): Promise<RecordWithId> {
        // Busca demanda existente
        const existing = await prismaTxn.demanda.findUnique({
            where: { id, removido_em: null },
            include: {
                acoes: { where: { removido_em: null } },
                arquivos: { where: { removido_em: null } },
            },
        });

        if (!existing) {
            throw new NotFoundException('Demanda não encontrada');
        }

        // Valida permissões baseado no status
        await this.validateUpdatePermission(existing, user);

        // Verifica se atualização requer versionamento (status Validação ou Publicado)
        const requiresSnapshot =
            existing.status === DemandaStatus.Validacao || existing.status === DemandaStatus.Publicado;

        // Valida atualizações se fornecidas
        if (dto.orgao_id) {
            await this.validateOrgaoAccess(prismaTxn, dto.orgao_id, user);
        }
        if (dto.valor) {
            await this.validateValor(prismaTxn, dto.valor, dto.finalidade ?? existing.finalidade);
        }
        if (dto.area_tematica_id) {
            await this.validateAreaTematica(prismaTxn, dto.area_tematica_id);
        }
        if (dto.acao_ids) {
            await this.validateAcoes(prismaTxn, dto.acao_ids, dto.area_tematica_id || existing.area_tematica_id);
        }
        if (dto.arquivos) {
            await this.validateArquivos(dto.arquivos);
        }

        // Cria snapshot se necessário
        if (requiresSnapshot) {
            await this.createSnapshot(prismaTxn, existing, user);
        }

        // Atualiza registro principal de Demanda
        const updateData: Prisma.DemandaUpdateInput = {
            atualizador: user.id ? { connect: { id: user.id } } : undefined,
            atualizado_em: new Date(),
        };

        if (dto.orgao_id !== undefined) updateData.orgao = { connect: { id: dto.orgao_id } };
        if (dto.unidade_responsavel !== undefined) updateData.unidade_responsavel = dto.unidade_responsavel;
        if (dto.nome_responsavel !== undefined) updateData.nome_responsavel = dto.nome_responsavel;
        if (dto.cargo_responsavel !== undefined) updateData.cargo_responsavel = dto.cargo_responsavel;
        if (dto.email_responsavel !== undefined) updateData.email_responsavel = dto.email_responsavel;
        if (dto.telefone_responsavel !== undefined) updateData.telefone_responsavel = dto.telefone_responsavel;
        if (dto.nome_projeto !== undefined) updateData.nome_projeto = dto.nome_projeto;
        if (dto.descricao !== undefined) updateData.descricao = dto.descricao;
        if (dto.justificativa !== undefined) updateData.justificativa = dto.justificativa;
        if (dto.valor !== undefined) updateData.valor = dto.valor;
        if (dto.finalidade !== undefined) updateData.finalidade = dto.finalidade;
        if (dto.observacao !== undefined) updateData.observacao = dto.observacao;
        if (dto.area_tematica_id !== undefined) updateData.area_tematica = { connect: { id: dto.area_tematica_id } };

        // Se versionando, incrementa versão e muda status para Validação
        if (requiresSnapshot) {
            updateData.versao = { increment: 1 };
            updateData.status = DemandaStatus.Validacao;
            updateData.data_status_atual = new Date();
            updateData.data_validacao = new Date();

            // Calcula dias no status anterior
            const days = this.calculateDaysInStatus(existing.data_status_atual);
            if (existing.status === DemandaStatus.Validacao) {
                updateData.dias_em_validacao = { increment: days };
            } else if (existing.status === DemandaStatus.Publicado) {
                updateData.dias_em_publicado = { increment: days };
            }
        }

        await prismaTxn.demanda.update({
            where: { id },
            data: updateData,
        });

        // Atualiza entidades aninhadas (acao_ids)
        if (dto.acao_ids) {
            // Soft delete de todos os existentes
            await prismaTxn.demandaAcao.updateMany({
                where: { demanda_id: id, removido_em: null },
                data: { removido_por: user.id, removido_em: new Date() },
            });

            // Cria novos
            for (const acaoId of dto.acao_ids) {
                await prismaTxn.demandaAcao.create({
                    data: {
                        demanda_id: id,
                        acao_id: acaoId,
                        criado_por: user.id,
                    },
                });
            }
        }

        // Atualiza entidades aninhadas (localizacoes) - via GeoLocService
        if (dto.localizacoes) {
            const geoTokens = dto.localizacoes.filter((l) => l);

            const geoDto = new CreateGeoEnderecoReferenciaDto();
            geoDto.tokens = geoTokens.length > 0 ? geoTokens : undefined;
            geoDto.tipo = 'Endereco';
            geoDto.demanda_id = id;

            await this.geolocService.upsertGeolocalizacao(geoDto, user, prismaTxn, new Date());
        }

        // Atualiza entidades aninhadas (arquivos) - lógica upsert
        if (dto.arquivos) {
            const existingIds = existing.arquivos.map((a) => a.id);
            const dtoIds = dto.arquivos.filter((a) => a.id).map((a) => a.id!);

            // Soft delete dos removidos
            const toDelete = existingIds.filter((id) => !dtoIds.includes(id));
            for (const arqId of toDelete) {
                await prismaTxn.demandaArquivo.update({
                    where: { id: arqId },
                    data: { removido_por: user.id, removido_em: new Date() },
                });
            }

            // Atualiza ou cria
            for (const arq of dto.arquivos) {
                if (arq.id && existingIds.includes(arq.id)) {
                    // Update
                    await prismaTxn.demandaArquivo.update({
                        where: { id: arq.id },
                        data: {
                            autoriza_divulgacao: arq.autoriza_divulgacao,
                            descricao: arq.descricao,
                            atualizado_por: user.id,
                            atualizado_em: new Date(),
                        },
                    });
                } else {
                    // Create
                    const arquivoId = this.uploadService.checkUploadOrDownloadToken(arq.upload_token);

                    await prismaTxn.demandaArquivo.create({
                        data: {
                            demanda_id: id,
                            arquivo_id: arquivoId,
                            autoriza_divulgacao: arq.autoriza_divulgacao,
                            descricao: arq.descricao,
                            criado_por: user.id,
                        },
                    });
                }
            }
        }

        // Cria registro de histórico se status mudou
        if (requiresSnapshot) {
            await prismaTxn.demandaHistorico.create({
                data: {
                    demanda_id: id,
                    status_anterior: existing.status,
                    status_novo: DemandaStatus.Validacao,
                    motivo: 'Demanda atualizada - retornou para Validação',
                    criado_por: user.id,
                },
            });
        }

        return { id };
    }

    async findAll(filters: FilterDemandaDto, user: PessoaFromJwt): Promise<ListDemandaDto> {
        // Monta conjunto de permissões
        const permissionsSet = await DemandaGetPermissionSet(user);

        // Monta cláusula where baseada nos filtros
        const where: Prisma.DemandaWhereInput = {
            removido_em: null,
        };

        // Aplica filtros de permissão
        if (permissionsSet.length > 0) {
            where.AND = permissionsSet;
        }

        // Aplica filtros adicionais
        if (filters.status) {
            where.status = filters.status;
        }
        if (filters.area_tematica_id) {
            where.area_tematica_id = filters.area_tematica_id;
        }
        if (filters.orgao_id) {
            // Valida se usuário pode acessar este filtro de órgão
            if (!user.hasSomeRoles(['CadastroDemanda.validar']) && filters.orgao_id !== user.orgao_id) {
                throw new HttpException('Usuário não possui permissão para ver demandas de outro órgão', 403);
            }
            where.orgao_id = filters.orgao_id;
        }
        if (filters.situacao) {
            where.situacao_encerramento = filters.situacao;
        }

        const demandas = await this.prisma.demanda.findMany({
            where,
            orderBy: [{ orgao: { sigla: 'asc' } }, { status: 'asc' }, { nome_projeto: 'asc' }],
            select: {
                id: true,
                versao: true,
                orgao: {
                    select: {
                        id: true,
                        sigla: true,
                        descricao: true,
                    },
                },
                unidade_responsavel: true,
                nome_responsavel: true,
                cargo_responsavel: true,
                email_responsavel: true,
                telefone_responsavel: true,
                nome_projeto: true,
                descricao: true,
                justificativa: true,
                valor: true,
                finalidade: true,
                observacao: true,
                situacao_encerramento: true,
                area_tematica: {
                    select: {
                        id: true,
                        nome: true,
                    },
                },
                geolocalizacao_referencias: {
                    where: { removido_em: null },
                    select: {
                        geo_localizacao: {
                            select: {
                                calc_regioes_nivel_3: true,
                            },
                        },
                    },
                },
                status: true,
                data_status_atual: true,
                data_publicado: true,
                criado_em: true,
            },
        });

        // Coleta todos os IDs de regiões de nível 3 para buscar de uma vez
        const regioesNivel3Ids = new Set<number>();
        demandas.forEach((d) => {
            d.geolocalizacao_referencias.forEach((ref) => {
                ref.geo_localizacao.calc_regioes_nivel_3.forEach((id) => regioesNivel3Ids.add(id));
            });
        });

        // Busca os nomes das regiões de nível 3
        const regioesMap = new Map<number, string>();
        if (regioesNivel3Ids.size > 0) {
            const regioes = await this.prisma.regiao.findMany({
                where: {
                    id: { in: Array.from(regioesNivel3Ids) },
                    removido_em: null,
                },
                select: {
                    id: true,
                    descricao: true,
                },
            });
            regioes.forEach((r) => regioesMap.set(r.id, r.descricao));
        }

        return {
            linhas: await Promise.all(
                demandas.map(async (d) => {
                    const permissoes = this.buildPermissions(d.status, user, d.orgao.id, d.data_publicado);

                    // Monta a string de localização com as subprefeituras
                    const subprefeituras = new Set<string>();
                    d.geolocalizacao_referencias.forEach((ref) => {
                        ref.geo_localizacao.calc_regioes_nivel_3.forEach((id) => {
                            const nome = regioesMap.get(id);
                            if (nome) subprefeituras.add(nome);
                        });
                    });
                    const localizacao = Array.from(subprefeituras).sort().join(', ');

                    return {
                        id: d.id,
                        versao: d.versao,
                        orgao: {
                            id: d.orgao.id,
                            nome_exibicao: `${d.orgao.sigla} - ${d.orgao.descricao}`,
                        },
                        unidade_responsavel: d.unidade_responsavel,
                        nome_responsavel: d.nome_responsavel,
                        cargo_responsavel: d.cargo_responsavel,
                        email_responsavel: d.email_responsavel,
                        telefone_responsavel: d.telefone_responsavel,
                        nome_projeto: d.nome_projeto,
                        descricao: d.descricao,
                        justificativa: d.justificativa,
                        valor: d.valor.toString(),
                        finalidade: d.finalidade,
                        observacao: d.observacao,
                        area_tematica: d.area_tematica,
                        status: d.status,
                        data_status_atual: Date2YMD.toString(d.data_status_atual),
                        criado_em: Date2YMD.toString(d.criado_em),
                        situacao_encerramento: d.situacao_encerramento,
                        localizacao,
                        permissoes,
                    };
                })
            ),
        };
    }

    /**
     * Busca todos os órgãos que possuem demandas, respeitando as permissões do usuário.
     * Usa groupBy para obter a lista de orgao_ids distintos e retorna os dados reduzidos dos órgãos.
     */
    async findOrgaosComDemandas(user: PessoaFromJwt): Promise<OrgaoReduzidoDto[]> {
        // Monta conjunto de permissões
        const permissionsSet = await DemandaGetPermissionSet(user);

        // Busca orgao_ids distintos usando groupBy
        const orgaoIdsResult = await this.prisma.demanda.groupBy({
            by: ['orgao_id'],
            where: {
                removido_em: null,
                AND: permissionsSet,
            },
            _count: { orgao_id: true },
        });

        const orgaoIds = orgaoIdsResult.map((r) => r.orgao_id);
        if (orgaoIds.length === 0) {
            return [];
        }

        // Busca os órgãos usando o serviço existente
        const filterDto = new FilterOrgaoDto();
        filterDto.ids = orgaoIds;
        filterDto.limit = orgaoIds.length + 1;

        return this.orgaoService.findReducedOrgao(filterDto);
    }

    async findOne(
        id: number,
        user: PessoaFromJwt,
        readonly: ReadOnlyBooleanType = 'ReadOnly'
    ): Promise<DemandaDetailDto> {
        const demanda = await this.prisma.demanda.findUnique({
            where: { id, removido_em: null },
            select: {
                id: true,
                versao: true,
                orgao: {
                    select: {
                        id: true,
                        sigla: true,
                        descricao: true,
                    },
                },
                unidade_responsavel: true,
                nome_responsavel: true,
                cargo_responsavel: true,
                email_responsavel: true,
                telefone_responsavel: true,
                nome_projeto: true,
                descricao: true,
                justificativa: true,
                valor: true,
                finalidade: true,
                observacao: true,
                area_tematica: {
                    select: {
                        id: true,
                        nome: true,
                    },
                },
                status: true,
                data_status_atual: true,
                data_publicado: true,
                criado_em: true,
                dias_em_registro: true,
                dias_em_validacao: true,
                dias_em_publicado: true,
                dias_em_encerrado: true,
                situacao_encerramento: true,
                acoes: {
                    where: { removido_em: null },
                    select: {
                        acao: {
                            select: {
                                id: true,
                                nome: true,
                            },
                        },
                    },
                },
                arquivos: {
                    where: { removido_em: null },
                    select: {
                        id: true,
                        autoriza_divulgacao: true,
                        descricao: true,
                        arquivo: {
                            select: {
                                ...PrismaArquivoComPreviewSelect,
                                TipoDocumento: { select: { id: true, titulo: true, descricao: true } },
                            },
                        },
                    },
                    orderBy: [{ autoriza_divulgacao: 'desc' }, { descricao: 'asc' }],
                },
            },
        });

        if (!demanda) {
            throw new NotFoundException('Demanda não encontrada');
        }

        // Verifica permissões via conjunto de permissões
        const permissionsSet = await DemandaGetPermissionSet(user);
        const canAccess = await this.prisma.demanda.count({
            where: {
                id,
                AND: permissionsSet,
            },
        });

        if (!canAccess) {
            throw new HttpException('Usuário não possui acesso a esta demanda', 403);
        }

        // Carrega geolocalização via GeoLocService
        const geoDto = new FindGeoEnderecoReferenciaDto();
        geoDto.demanda_id = id;
        const geoReferencias = await this.geolocService.carregaReferencias(geoDto);
        const geolocalizacao = geoReferencias.get(id) || [];

        // Busca o histórico mais recente
        const ultimoHistorico = await this.prisma.demandaHistorico.findFirst({
            where: { demanda_id: id },
            orderBy: { criado_em: 'desc' },
            select: {
                id: true,
                status_anterior: true,
                status_novo: true,
                motivo: true,
                situacao_encerramento: true,
                criado_em: true,
                criador: {
                    select: {
                        id: true,
                        nome_exibicao: true,
                    },
                },
            },
        });

        const permissoes = this.buildPermissions(demanda.status, user, demanda.orgao.id, demanda.data_publicado);

        // Se modo ReadWrite e usuário não tem permissão de edição, lança erro
        if (readonly === 'ReadWrite' && !permissoes.pode_editar) {
            throw new HttpException('Você não tem permissão para editar esta demanda.', 400);
        }

        return {
            id: demanda.id,
            versao: demanda.versao,
            orgao: {
                id: demanda.orgao.id,
                nome_exibicao: `${demanda.orgao.sigla} - ${demanda.orgao.descricao}`,
            },
            unidade_responsavel: demanda.unidade_responsavel,
            nome_responsavel: demanda.nome_responsavel,
            cargo_responsavel: demanda.cargo_responsavel,
            email_responsavel: demanda.email_responsavel,
            telefone_responsavel: demanda.telefone_responsavel,
            nome_projeto: demanda.nome_projeto,
            descricao: demanda.descricao,
            justificativa: demanda.justificativa,
            valor: demanda.valor.toString(),
            finalidade: demanda.finalidade,
            observacao: demanda.observacao,
            area_tematica: demanda.area_tematica,
            status: demanda.status,
            data_status_atual: Date2YMD.toString(demanda.data_status_atual),
            criado_em: Date2YMD.toString(demanda.criado_em),
            dias_em_registro: demanda.dias_em_registro,
            dias_em_validacao: demanda.dias_em_validacao,
            dias_em_publicado: demanda.dias_em_publicado,
            dias_em_encerrado: demanda.dias_em_encerrado,
            situacao_encerramento: demanda.situacao_encerramento,
            acoes: demanda.acoes.map((a) => a.acao),
            geolocalizacao,
            arquivos: demanda.arquivos.map((a) => ({
                id: a.id,
                autoriza_divulgacao: a.autoriza_divulgacao,
                descricao: a.descricao,
                tipo_documento: a.arquivo.TipoDocumento,
                arquivo: BuildArquivoBaseDto(
                    a.arquivo as PrismaArquivoComPreviewPayload,
                    (id, expiresIn) => this.uploadService.getDownloadToken(id, expiresIn).download_token
                ),
            })),
            permissoes,
            ultimo_historico: ultimoHistorico
                ? {
                      id: ultimoHistorico.id,
                      status_anterior: ultimoHistorico.status_anterior,
                      status_novo: ultimoHistorico.status_novo,
                      motivo: ultimoHistorico.motivo,
                      situacao_encerramento: ultimoHistorico.situacao_encerramento,
                      criado_por: ultimoHistorico.criador,
                      criado_em: Date2YMD.toString(ultimoHistorico.criado_em),
                  }
                : null,
        };
    }

    async remove(id: number, user: PessoaFromJwt): Promise<void> {
        await this.prisma.$transaction(async (prismaTxn: Prisma.TransactionClient): Promise<void> => {
            const demanda = await prismaTxn.demanda.findUnique({
                where: { id, removido_em: null },
            });

            if (!demanda) {
                throw new NotFoundException('Demanda não encontrada');
            }

            // Verifica permissões
            const permissoes = this.buildPermissions(demanda.status, user, demanda.orgao_id, demanda.data_publicado);
            if (!permissoes.pode_remover) {
                throw new HttpException('Usuário não possui permissão para remover esta demanda', 403);
            }

            if (demanda.status === DemandaStatus.Publicado) {
                await this.cacheKvService.setDeleted(`demandas:${id}`);
            }

            // Soft delete do registro principal
            await prismaTxn.demanda.update({
                where: { id },
                data: {
                    removido_por: user.id,
                    removido_em: new Date(),
                },
            });

            // Soft delete em cascata
            await prismaTxn.demandaAcao.updateMany({
                where: { demanda_id: id, removido_em: null },
                data: { removido_por: user.id, removido_em: new Date() },
            });

            await prismaTxn.geoLocalizacaoReferencia.updateMany({
                where: { demanda_id: id, removido_em: null },
                data: { removido_por: user.id, removido_em: new Date() },
            });

            await prismaTxn.demandaArquivo.updateMany({
                where: { demanda_id: id, removido_em: null },
                data: { removido_por: user.id, removido_em: new Date() },
            });

            // Caso exista vínculos, invalida.
            await prismaTxn.distribuicaoRecursoVinculo.updateMany({
                where: { demanda_id: id, removido_em: null },
                data: { invalidado_em: new Date(), motivo_invalido: 'Demanda removida' },
            });
        });
    }

    // Histórico
    async getHistorico(id: number, user: PessoaFromJwt): Promise<DemandaHistoricoDto[]> {
        const demanda = await this.prisma.demanda.findUnique({ where: { id, removido_em: null } });
        if (!demanda) {
            throw new NotFoundException('Demanda não encontrada');
        }

        // Verifica permissões via conjunto de permissões
        const permissionsSet = await DemandaGetPermissionSet(user);
        const canAccess = await this.prisma.demanda.count({
            where: {
                id,
                AND: permissionsSet,
            },
        });

        if (!canAccess) {
            throw new HttpException('Usuário não possui acesso a esta demanda', 403);
        }

        const historico = await this.prisma.demandaHistorico.findMany({
            where: { demanda_id: id },
            orderBy: { criado_em: 'desc' },
            select: {
                id: true,
                status_anterior: true,
                status_novo: true,
                motivo: true,
                situacao_encerramento: true,
                criado_em: true,
                criador: {
                    select: {
                        id: true,
                        nome_exibicao: true,
                    },
                },
            },
        });

        return historico.map((h) => ({
            id: h.id,
            status_anterior: h.status_anterior,
            status_novo: h.status_novo,
            motivo: h.motivo,
            situacao_encerramento: h.situacao_encerramento,
            criado_por: h.criador,
            criado_em: Date2YMD.toString(h.criado_em),
        }));
    }

    /**
     * Monta permissões baseado no estado do workflow e papel do usuário
     */
    private buildPermissions(
        status: DemandaStatus,
        user: PessoaFromJwt,
        demandaOrgaoId: number,
        dataPublicado: Date | null
    ): DemandaPermissoesDto {
        const isSeri = user.hasSomeRoles(['CadastroDemanda.validar']);
        const isOwnerOrgao = demandaOrgaoId === user.orgao_id;

        // Padrão: sem permissões
        const permissoes: DemandaPermissoesDto = {
            pode_editar: false,
            pode_enviar: false,
            pode_validar: false,
            pode_devolver: false,
            pode_cancelar: false,
            pode_remover: false,
        };

        switch (status) {
            case DemandaStatus.Registro:
                // dono pode editar, enviar, remover
                if (isOwnerOrgao) {
                    permissoes.pode_editar = true;
                    permissoes.pode_enviar = true;
                    permissoes.pode_cancelar = true;
                    // Não pode remover se foi devolvida após publicação
                    permissoes.pode_remover = dataPublicado === null;
                }
                // SERI pode cancelar, remover
                if (isSeri) {
                    permissoes.pode_enviar = true;
                    permissoes.pode_editar = true;
                    permissoes.pode_cancelar = true;
                    // Não pode remover se foi devolvida após publicação
                    permissoes.pode_remover = dataPublicado === null;
                }
                break;

            case DemandaStatus.Validacao:
                if (isSeri) {
                    permissoes.pode_editar = true;
                    permissoes.pode_validar = true;
                    permissoes.pode_devolver = true;
                    permissoes.pode_cancelar = true;
                }
                break;

            case DemandaStatus.Publicado:
                if (isSeri) {
                    // Apenas pra deixar claro que *NÃO* pode editar aqui, mesmo sendo a SERI
                    permissoes.pode_editar = false;
                    permissoes.pode_devolver = true;
                    permissoes.pode_cancelar = true;
                }
                break;

            case DemandaStatus.Encerrado:
                // principalmente aqui, provavelmente a SERI pode voltar?
                break;
        }

        return permissoes;
    }

    private async validateUpdatePermission(
        demanda: { id: number; status: DemandaStatus; orgao_id: number; data_publicado: Date | null },
        user: PessoaFromJwt
    ): Promise<void> {
        const permissoes = this.buildPermissions(demanda.status, user, demanda.orgao_id, demanda.data_publicado);

        if (!permissoes.pode_editar) {
            throw new HttpException('Usuário não possui permissão para editar esta demanda', 403);
        }
    }

    async changeStatus(
        id: number,
        user: PessoaFromJwt,
        fromStatus: DemandaStatus,
        toStatus: DemandaStatus,
        motivo: string | null,
        situacaoEncerramento?: DemandaSituacao,
        prismaTxn?: Prisma.TransactionClient
    ): Promise<RecordWithId> {
        // If a transaction client is provided, run within it (no new transaction)
        if (prismaTxn) {
            return this.changeStatusInternal(id, user, fromStatus, toStatus, motivo, situacaoEncerramento, prismaTxn);
        }

        // Caso contrário, cria uma nova transação
        return this.prisma.$transaction(
            async (txn: Prisma.TransactionClient): Promise<RecordWithId> => {
                return this.changeStatusInternal(id, user, fromStatus, toStatus, motivo, situacaoEncerramento, txn);
            },
            {
                isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
                maxWait: 15000,
                timeout: 30000,
            }
        );
    }

    private async changeStatusInternal(
        id: number,
        user: PessoaFromJwt,
        fromStatus: DemandaStatus,
        toStatus: DemandaStatus,
        motivo: string | null,
        situacaoEncerramento: DemandaSituacao | undefined,
        prismaTxn: Prisma.TransactionClient
    ): Promise<RecordWithId> {
        const demanda = await prismaTxn.demanda.findUnique({ where: { id, removido_em: null } });
        if (!demanda) {
            throw new NotFoundException('Demanda não encontrada');
        }

        if (demanda.status !== fromStatus) {
            throw new BadRequestException(`Demanda não está no status esperado: ${fromStatus}`);
        }

        const days = this.calculateDaysInStatus(demanda.data_status_atual);

        const updateData: Prisma.DemandaUpdateInput = {
            status: toStatus,
            data_status_atual: new Date(),
            atualizador: { connect: { id: user.id } },
            atualizado_em: new Date(),
        };

        // Incrementa contador de dias para status anterior
        if (fromStatus === DemandaStatus.Registro) {
            updateData.dias_em_registro = { increment: days };
        } else if (fromStatus === DemandaStatus.Validacao) {
            updateData.dias_em_validacao = { increment: days };
        } else if (fromStatus === DemandaStatus.Publicado) {
            updateData.dias_em_publicado = { increment: days };
        } else if (fromStatus === DemandaStatus.Encerrado) {
            updateData.dias_em_encerrado = { increment: days };
        }

        // Define timestamp para novo status se for primeira vez
        if (toStatus === DemandaStatus.Validacao && !demanda.data_validacao) {
            updateData.data_validacao = new Date();
        } else if (toStatus === DemandaStatus.Publicado && !demanda.data_publicado) {
            updateData.data_publicado = new Date();
        } else if (toStatus === DemandaStatus.Encerrado && !demanda.data_encerrado) {
            updateData.data_encerrado = new Date();
        }

        // Define situacao_encerramento se transicionando para Encerrado
        if (toStatus === DemandaStatus.Encerrado && situacaoEncerramento) {
            updateData.situacao_encerramento = situacaoEncerramento;
        } else {
            // Apenas pro futuro, hj não tem como chegar aqui pq o encerramento é final
            updateData.situacao_encerramento = null;
        }

        await prismaTxn.demanda.update({ where: { id }, data: updateData });

        // Cria registro de histórico
        await prismaTxn.demandaHistorico.create({
            data: {
                demanda_id: id,
                status_anterior: fromStatus,
                status_novo: toStatus,
                motivo,
                situacao_encerramento: toStatus === DemandaStatus.Encerrado ? (situacaoEncerramento ?? null) : null,
                criado_por: user.id,
            },
        });

        // Envio de e-mail quando demanda retorna ao status Registro
        if (toStatus === DemandaStatus.Registro && fromStatus !== DemandaStatus.Registro) {
            await this.enviarEmailDemanda(
                prismaTxn,
                id,
                'Solicitado ajuste da Demanda',
                'demanda-ajuste-solicitado.html'
            );
        }

        // Envio de e-mail quando demanda é cancelada
        if (toStatus === DemandaStatus.Encerrado && situacaoEncerramento === DemandaSituacao.Cancelada) {
            await this.enviarEmailDemanda(prismaTxn, id, 'Demanda cancelada', 'demanda-cancelada.html');
        }

        return { id };
    }

    private calculateDaysInStatus(dataStatusAtual: Date): number {
        const now = new Date();
        const diff = now.getTime() - dataStatusAtual.getTime();
        return Math.floor(diff / (1000 * 60 * 60 * 24));
    }

    private async createSnapshot(
        prismaTxn: Prisma.TransactionClient,
        demanda: any,
        user: PessoaFromJwt
    ): Promise<void> {
        // Monta objeto de dados atuais
        const dadosAtuais = {
            orgao_id: demanda.orgao_id,
            unidade_responsavel: demanda.unidade_responsavel,
            nome_responsavel: demanda.nome_responsavel,
            cargo_responsavel: demanda.cargo_responsavel,
            email_responsavel: demanda.email_responsavel,
            telefone_responsavel: demanda.telefone_responsavel,
            nome_projeto: demanda.nome_projeto,
            descricao: demanda.descricao,
            justificativa: demanda.justificativa,
            valor: demanda.valor?.toString(),
            finalidade: demanda.finalidade,
            observacao: demanda.observacao,
            area_tematica_id: demanda.area_tematica_id,
            status: demanda.status,
            situacao_encerramento: demanda.situacao_encerramento,
        };

        // Obtém snapshot anterior para calcular diff
        const previousSnapshot = await prismaTxn.demandaSnapshot.findFirst({
            where: { demanda_id: demanda.id },
            orderBy: { versao: 'desc' },
        });

        let dadosDiff: Record<string, any> | null = null;

        if (previousSnapshot) {
            const previousData = previousSnapshot.dados_originais as Record<string, any>;
            dadosDiff = ObjectDiff(previousData, dadosAtuais);
        }

        await prismaTxn.demandaSnapshot.create({
            data: {
                demanda_id: demanda.id,
                versao: demanda.versao,
                dados_originais: dadosAtuais,
                dados_diff: dadosDiff as any,
                criado_por: user.id,
            },
        });
    }

    private async validateOrgaoAccess(
        prisma: Prisma.TransactionClient | PrismaService,
        orgaoId: number,
        user: PessoaFromJwt
    ): Promise<void> {
        // Se usuário tem permissão de validar, pode acessar qualquer órgão
        if (user.hasSomeRoles(['CadastroDemanda.validar'])) {
            return;
        }

        // Caso contrário, usuário só pode acessar seu próprio órgão
        if (orgaoId !== user.orgao_id) {
            throw new HttpException('Usuário não possui acesso a este órgão', 403);
        }
    }

    private async validateValor(
        prisma: Prisma.TransactionClient,
        valor: string,
        finalidade: DemandaFinalidade
    ): Promise<void> {
        const config = await prisma.demandaConfig.findFirst({
            where: {
                ativo: true,
                removido_em: null,
            },
        });

        if (!config) {
            return; // Sem config ativa, pula validação
        }

        const valorMinimo =
            finalidade === DemandaFinalidade.Investimento
                ? config.valor_minimo_investimento
                : config.valor_minimo_custeio;
        const valorMaximo =
            finalidade === DemandaFinalidade.Investimento
                ? config.valor_maximo_investimento
                : config.valor_maximo_custeio;

        const valorNum = parseFloat(valor);

        if (config.bloqueio_valor_min && valorNum < parseFloat(valorMinimo.toString())) {
            throw new BadRequestException(
                `Valor não pode ser menor que o mínimo configurado para ${finalidade}: R$ ${valorMinimo}`
            );
        }

        if (config.bloqueio_valor_max && valorNum > parseFloat(valorMaximo.toString())) {
            throw new BadRequestException(
                `Valor não pode ser maior que o máximo configurado para ${finalidade}: R$ ${valorMaximo}`
            );
        }
    }

    private async validateAreaTematica(prisma: Prisma.TransactionClient, areaTematicaId: number): Promise<void> {
        const area = await prisma.areaTematica.findUnique({
            where: { id: areaTematicaId, removido_em: null },
        });

        if (!area) {
            throw new NotFoundException('Área Temática não encontrada');
        }

        if (!area.ativo) {
            throw new BadRequestException('Área Temática não está ativa');
        }
    }

    private async validateAcoes(
        prisma: Prisma.TransactionClient,
        acaoIds: number[],
        areaTematicaId: number
    ): Promise<void> {
        const acoes = await prisma.acao.findMany({
            where: {
                id: { in: acaoIds },
                removido_em: null,
            },
        });

        if (acoes.length !== acaoIds.length) {
            throw new NotFoundException('Uma ou mais ações não foram encontradas');
        }

        for (const acao of acoes) {
            if (!acao.ativo) {
                throw new BadRequestException(`Ação ${acao.nome} não está ativa`);
            }

            if (acao.area_tematica_id !== areaTematicaId) {
                throw new BadRequestException(`Ação ${acao.nome} não pertence à área temática selecionada`);
            }
        }
    }

    private async validateArquivos(arquivos: any[]): Promise<void> {
        const autorizados = arquivos.filter((a) => a.autoriza_divulgacao);
        if (autorizados.length > 3) {
            throw new BadRequestException('Máximo de 3 arquivos com autorização de divulgação permitidos');
        }
    }

    /**
     * Método genérico para enviar e-mails relacionados a demandas.
     * Reúne as informações da demanda e envia o e-mail com o assunto e template especificados.
     */
    private async enviarEmailDemanda(
        prismaTxn: Prisma.TransactionClient,
        demandaId: number,
        subject: string,
        template: string
    ): Promise<void> {
        // Buscar dados da demanda
        const demanda = await prismaTxn.demanda.findUnique({
            where: { id: demandaId },
            select: {
                nome_responsavel: true,
                email_responsavel: true,
                nome_projeto: true,
                valor: true,
                area_tematica: {
                    select: {
                        nome: true,
                    },
                },
            },
        });

        if (!demanda) {
            return; // Se não encontrar a demanda, não envia email
        }

        // Buscar configuração do órgão
        const orgaoConfig = await this.smaeConfigService.getConfig('COMUNICADO_EMAIL_ORGAO_ID');
        const orgaoId = orgaoConfig ? parseInt(orgaoConfig, 10) : null;
        if (!orgaoId) throw new Error('Erro ao buscar configuração de órgão para envio de email');

        const orgao = await prismaTxn.orgao.findUnique({
            where: { id: orgaoId },
            select: { descricao: true },
        });

        if (!orgao) {
            throw new Error('Erro ao buscar dados do órgão para envio de e-mail');
        }

        // Obter URL base do SMAE e construir URL específica da demanda
        const smaeUrl = await this.smaeConfigService.getBaseUrl('URL_LOGIN_SMAE');
        const demandaUrl = `${smaeUrl}/transferencias-voluntarias/demandas/${demandaId}`;

        // Formatar o valor no padrão brasileiro (pt-BR): separador de milhares (.) e decimal (,)
        const valorNumerico = parseFloat(demanda.valor.toString());
        const valorFormatado = valorNumerico.toLocaleString('pt-BR', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
        });

        // Enviar e-mail
        await prismaTxn.emaildbQueue.create({
            data: {
                id: uuidv7(),
                config_id: 1,
                subject,
                template,
                to: demanda.email_responsavel,
                variables: {
                    nome_responsavel: demanda.nome_responsavel,
                    nome_projeto: demanda.nome_projeto,
                    valor: valorFormatado,
                    area_tematica: demanda.area_tematica.nome,
                    orgao_nome: orgao.descricao,
                    smae_url: demandaUrl,
                },
            },
        });
    }

    async createAcao(dto: CreateDemandaAcaoDto, user: PessoaFromJwt) {
        try {
            dto.validaDependencias();
        } catch (error: any) {
            throw new HttpException(error.message, 400);
        }

        // Apenas testa se pode ler, pois a ação será testado abaixo
        const demanda = await this.findOne(dto.demanda_id, user, 'ReadOnly');

        if (!dto.podeExecutar(demanda.permissoes)) {
            throw new HttpException(`Não é possível executar ação ${dto.acao} no momento`, 400);
        }

        // Se a ação for 'editar', apenas atualiza os dados sem mudar o status
        if (dto.acao === 'editar') {
            if (!dto.edicao) {
                throw new HttpException('Dados de edição são obrigatórios para a ação editar', 400);
            }
            // Executa a atualização (sem mudança de status)
            return this.update(dto.demanda_id, dto.edicao, user);
        }

        // Para outras ações (enviar, validar, devolver, cancelar)
        const transition = dto.fsmState(demanda.status);
        if (!transition)
            throw new HttpException(`Ação ${dto.acao} não pode ser executada no status atual: ${demanda.status}`, 400);

        // Se houver dados de edição e o usuário tiver permissão para editar, executa ambos em uma transação
        if (dto.edicao && demanda.permissoes.pode_editar) {
            const result = await this.prisma.$transaction(
                async (prismaTxn: Prisma.TransactionClient) => {
                    // Primeiro atualiza os dados
                    await this.update(dto.demanda_id, dto.edicao!, user, prismaTxn);

                    // Depois executa a mudança de status
                    return this.changeStatus(
                        dto.demanda_id,
                        user,
                        transition.from,
                        transition.to,
                        dto.motivo || null,
                        dto.acao === 'cancelar' ? DemandaSituacao.Cancelada : undefined,
                        prismaTxn
                    );
                },
                {
                    isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
                    maxWait: 15000,
                    timeout: 30000,
                }
            );

            // Após a transação, processa cache e task
            await this.handlePostStatusChange(dto.demanda_id, transition.from, transition.to, user);

            return result;
        }

        // Sem edição, apenas executa a mudança de status
        const result = await this.changeStatus(
            dto.demanda_id,
            user,
            transition.from,
            transition.to,
            dto.motivo || null,
            dto.acao === 'cancelar' ? DemandaSituacao.Cancelada : undefined
        );

        // Processa cache e task após mudança de status
        await this.handlePostStatusChange(dto.demanda_id, transition.from, transition.to, user);

        return result;
    }

    async handlePostStatusChange(
        demandaId: number,
        fromStatus: DemandaStatus,
        toStatus: DemandaStatus,
        user: PessoaFromJwt
    ): Promise<void> {
        if (toStatus === DemandaStatus.Publicado || fromStatus === DemandaStatus.Publicado) {
            await this.cacheKvService.setDeleted(`demandas:${demandaId}`);

            // Precisa atualizar a listagem
            await this.taskService.create(
                {
                    type: 'refresh_demanda',
                    params: {
                        // tudo exceto refreshGeocamadas
                    },
                },
                user
            );
        }
    }

    /**
     * Envia e-mail global de novas oportunidades para todos os parlamentares eleitos na eleição vigente
     * que não são suplentes. Limite de 1 envio por dia (global, timezone America/Sao_Paulo).
     */
    async enviarEmailParaParlamentares(dto: EnviarEmailParlamentaresDto, user: PessoaFromJwt): Promise<RecordWithId> {
        const result = await this.prisma.$transaction(async (prismaTxn: Prisma.TransactionClient) => {
            // Verifica limite diário global (timezone America/Sao_Paulo)
            // Em homologação, o limite pode ser desabilitado via config
            const limiteDesabilitado = await this.smaeConfigService.getConfigBooleanWithDefault(
                'DISABLE_LIMITE_DIARIO_EMAIL_PARLAMENTAR',
                false
            );

            if (!limiteDesabilitado) {
                const hoje = await prismaTxn.$queryRaw<[{ inicio: Date; fim: Date }]>`
                    SELECT
                        (now() AT TIME ZONE 'America/Sao_Paulo')::date::timestamptz AS inicio,
                        ((now() AT TIME ZONE 'America/Sao_Paulo')::date + interval '1 day')::timestamptz AS fim
                `;
                const envioHoje = await prismaTxn.demandaEmailParlamentar.findFirst({
                    where: {
                        criado_em: {
                            gte: hoje[0].inicio,
                            lt: hoje[0].fim,
                        },
                    },
                });
                if (envioHoje) {
                    throw new HttpException('Já foi realizado um envio de e-mail para parlamentares hoje', 400);
                }
            }

            // Busca todas as eleições vigentes
            const eleicoesVigentes = await prismaTxn.eleicao.findMany({
                where: { atual_para_mandatos: true, removido_em: null },
            });

            if (eleicoesVigentes.length === 0) {
                throw new HttpException('Não há eleição vigente configurada', 400);
            }

            // Busca parlamentares eleitos que não são suplentes (de todas as eleições vigentes)
            const mandatos = await prismaTxn.parlamentarMandato.findMany({
                where: {
                    eleicao_id: { in: eleicoesVigentes.map((e) => e.id) },
                    eleito: true,
                    suplencia: null,
                    removido_em: null,
                    email: { not: null },
                },
                include: {
                    parlamentar: {
                        select: {
                            id: true,
                            nome: true,
                            nome_popular: true,
                        },
                    },
                    partido_atual: {
                        select: {
                            sigla: true,
                        },
                    },
                },
            });

            if (mandatos.length === 0) {
                throw new HttpException('Não há parlamentares eleitos com e-mail cadastrado na eleição vigente', 400);
            }

            // Buscar configuração do órgão e URL do SMAE
            const orgaoConfig = await this.smaeConfigService.getConfig('COMUNICADO_EMAIL_ORGAO_ID');
            const orgaoId = orgaoConfig ? parseInt(orgaoConfig, 10) : null;
            if (!orgaoId) throw new Error('Erro ao buscar configuração de órgão para envio de email');

            const orgao = await prismaTxn.orgao.findUnique({
                where: { id: orgaoId },
                select: { descricao: true },
            });

            if (!orgao) {
                throw new Error('Erro ao buscar dados do órgão para envio de e-mail');
            }

            const smaeUrl = await this.smaeConfigService.getBaseUrl('URL_LOGIN_SMAE');
            const linkPortfolio = `${smaeUrl}/publico/demandas`;

            // Monta nomes dos parlamentares separados por vírgula
            const nomesParlamentares = mandatos.map((m) => m.parlamentar.nome_popular || m.parlamentar.nome).join(', ');

            const assuntoFinal = dto.assunto || 'Propostas de Demandas - Emendas Parlamentares';

            const corpoFallback = `À Sua Excelência,\n\nReafirmo o interesse da Prefeitura de São Paulo em fortalecer a parceria entre V.Exa e o nosso município através da execução de Emendas Parlamentares.\n\nAproveito para encaminhar propostas de demandas do nosso município, que poderão ensejar a formulação de Emendas Parlamentares à LOA. As propostas de demandas estão disponíveis através do site ${linkPortfolio}\n\nRessalto a possibilidade da destinação de outras Emendas de acordo com o vosso trabalho no interesse do nosso município.\n\nDestaco também que o quanto antes for apresentado interesse em indicar emendas para o município de São Paulo, maior a exequibilidade das demandas.\n\nNosso apreço e gratidão pela atenção sempre dispensada a esta municipalidade.\n\nAtenciosamente,\nSERI – ${orgao.descricao}`;

            const corpoSanitizado = HtmlSanitizer(dto.corpo);
            const corpoFinal = corpoSanitizado || corpoFallback;

            // Cria registro do lote de envio
            const lote = await prismaTxn.demandaEmailParlamentar.create({
                data: {
                    assunto: assuntoFinal,
                    corpo: corpoFinal,
                    nomes_parlamentares: nomesParlamentares,
                    criado_por: user.id,
                },
            });

            // Para cada parlamentar, envia o e-mail e cria item
            for (const mandato of mandatos) {
                const cargoTexto = this.formatarCargoParlamentar(mandato.cargo);
                const emailId = uuidv7();

                await prismaTxn.emaildbQueue.create({
                    data: {
                        id: emailId,
                        config_id: 1,
                        subject: assuntoFinal,
                        template: 'parlamentar-convite-emendas.html',
                        to: mandato.email!,
                        variables: {
                            cargo_parlamentar: cargoTexto,
                            nome_parlamentar: mandato.parlamentar.nome,
                            corpo: corpoSanitizado,
                            link_portfolio: linkPortfolio,
                            orgao_nome: orgao.descricao,
                        },
                    },
                });

                await prismaTxn.demandaEmailParlamentarItem.create({
                    data: {
                        demanda_email_parlamentar_id: lote.id,
                        parlamentar_id: mandato.parlamentar.id,
                        email: mandato.email!,
                        emaildb_queue_id: emailId,
                    },
                });
            }

            return { id: lote.id };
        });

        return result;
    }

    /**
     * Lista os lotes de e-mails enviados para parlamentares, com paginação e busca textual.
     */
    async listarEmailsParlamentares(
        filters: FilterDemandaEmailParlamentarDto,
        user: PessoaFromJwt
    ): Promise<ListDemandaEmailParlamentarDto> {
        const ipp = filters.ipp ?? 25;
        const page = filters.pagina ?? 1;
        let total_registros = 0;
        let retToken = filters.token_paginacao;

        if (page > 1 && !filters.token_paginacao) {
            throw new HttpException('Campo token_paginacao é obrigatório para paginação', 400);
        }

        const filterToken = filters.token_paginacao;
        // Remove campos de paginação para calcular hash consistente
        const filtersForHash = { ...filters };
        delete filtersForHash.pagina;
        delete filtersForHash.token_paginacao;

        // Construir condições de busca combinada (data + palavras-chave)
        const searchConditions = await this.buildEmailParlamentarSearchConditions(filters.palavra_chave);

        const where: Prisma.DemandaEmailParlamentarWhereInput = {
            ...(searchConditions ? { OR: searchConditions } : {}),
        };

        if (filterToken) {
            const decoded = this.decodeNextPageToken(filterToken, filtersForHash);
            total_registros = decoded.total_rows;
        }

        const offset = (page - 1) * ipp;

        const [countResult, linhas] = await this.prisma.$transaction([
            filterToken
                ? this.prisma.demandaEmailParlamentar.count({ where: { id: -1 } }) // skip count when token exists
                : this.prisma.demandaEmailParlamentar.count({ where }),
            this.prisma.demandaEmailParlamentar.findMany({
                where,
                orderBy: { criado_em: 'desc' },
                skip: offset,
                take: ipp,
                select: {
                    id: true,
                    assunto: true,
                    nomes_parlamentares: true,
                    corpo: true,
                    criado_em: true,
                    criador: {
                        select: {
                            id: true,
                            nome_exibicao: true,
                        },
                    },
                },
            }),
        ]);

        if (!filterToken) {
            total_registros = countResult;
            const body: AnyPageTokenJwtBody = {
                search_hash: Object2Hash(filtersForHash),
                ipp,
                issued_at: Date.now(),
                total_rows: total_registros,
            };
            retToken = this.jwtService.sign(body);
        }

        const tem_mais = offset + linhas.length < total_registros;
        const paginas = Math.ceil(total_registros / ipp);

        return {
            linhas: linhas.map((l, index) => ({
                id: l.id,
                assunto: l.assunto,
                corpo: index === 0 ? l.corpo : null,
                nomes_parlamentares: l.nomes_parlamentares,
                criado_por: {
                    id: l.criador.id,
                    nome_exibicao: l.criador.nome_exibicao,
                },
                criado_em: Date2YMD.toString(l.criado_em),
            })),
            tem_mais,
            total_registros,
            pagina_corrente: page,
            paginas,
            token_paginacao: retToken ?? null,
            token_ttl: PAGINATION_TOKEN_TTL,
        };
    }

    /**
     * Constrói condições de busca combinada para e-mails de parlamentares.
     * Detecta padrão de data (YYYY-MM-DD ou DD/MM/YYYY) para buscar por criado_em,
     * e busca nos vetores de palavras-chave (tsvector) por assunto e nomes.
     */
    private async buildEmailParlamentarSearchConditions(
        palavraChave: string | undefined
    ): Promise<Prisma.DemandaEmailParlamentarWhereInput[] | undefined> {
        if (!palavraChave) return undefined;

        const searchConditions: Prisma.DemandaEmailParlamentarWhereInput[] = [];

        // Detectar padrão de data: YYYY-MM-DD ou DD/MM/YYYY
        const matchIso = palavraChave.match(/\b(\d{4}-\d{2}-\d{2})\b/);
        const matchBr = palavraChave.match(/\b(\d{2})\/(\d{2})\/(\d{4})\b/);

        if (matchIso) {
            const date = new Date(matchIso[1] + 'T00:00:00');
            if (!isNaN(date.getTime())) {
                const end = new Date(date);
                end.setDate(end.getDate() + 1);
                searchConditions.push({ criado_em: { gte: date, lt: end } });
            }
        } else if (matchBr) {
            const date = new Date(`${matchBr[3]}-${matchBr[2]}-${matchBr[1]}T00:00:00`);
            if (!isNaN(date.getTime())) {
                const end = new Date(date);
                end.setDate(end.getDate() + 1);
                searchConditions.push({ criado_em: { gte: date, lt: end } });
            }
        }

        // Buscar nos vetores (palavras-chave)
        const idsPalavrasChave = await PrismaHelpers.buscaIdsPalavraChave(
            this.prisma,
            'demanda_email_parlamentar',
            palavraChave
        );

        if (idsPalavrasChave !== undefined && idsPalavrasChave.length > 0) {
            searchConditions.push({ id: { in: idsPalavrasChave } });
        }

        return searchConditions.length > 0 ? searchConditions : undefined;
    }

    private decodeNextPageToken(jwt: string | undefined, filters: Record<string, any>): AnyPageTokenJwtBody {
        let tmp: AnyPageTokenJwtBody | null = null;

        try {
            if (jwt) tmp = this.jwtService.verify(jwt) as AnyPageTokenJwtBody;
        } catch {
            throw new HttpException('token_paginacao inválido', 400);
        }
        if (!tmp) throw new HttpException('token_paginacao inválido ou faltando', 400);

        if (tmp.search_hash !== Object2Hash(filters)) {
            throw new HttpException(
                'Parâmetros da busca não podem ser diferente da busca inicial para avançar na paginação.',
                400
            );
        }
        return tmp;
    }

    private formatarCargoParlamentar(cargo: string): string {
        const cargos: Record<string, string> = {
            Senador: 'Senador(a)',
            DeputadoFederal: 'Deputado(a) Federal',
            DeputadoEstadual: 'Deputado(a) Estadual',
            Vereador: 'Vereador(a)',
        };
        return cargos[cargo] || cargo;
    }
}
